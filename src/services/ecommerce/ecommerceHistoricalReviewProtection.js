import {
  ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED,
  ECOMMERCE_POS_DRAFT_PERMISSION_DENIED
} from './ecommercePosErrorCodes';
import { useActiveOrders } from '../../hooks/pos/useActiveOrders';
import { useAppStore } from '../../store/useAppStore';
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
import { getEcommerceOrder } from './ecommerceOrderServiceBase';
import {
  getEcommercePosContextIdentity,
  getEcommercePosDeviceIdentity,
  getEcommercePosDraftId
} from './ecommercePosDraftServiceBase';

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

const buildReviewFence = ({ order, actorHandle, licenseIdentity, createdAt }) => ({
  version: 1,
  kind: 'historical_review_protection_pending',
  state: 'server_protection_pending',
  orderId: order.id,
  ecommerceOrderId: order.ecommerceOrderId,
  licenseIdentity,
  actorKey: actorHandle.actorKey,
  deviceRef: actorHandle.deviceRef,
  tenantOpaqueId: actorHandle.tenant?.opaqueId || null,
  tenantDatabaseName: actorHandle.tenant?.databaseName || null,
  createdAt
});

const sameFenceOwner = (fence, expected) => Boolean(fence?.version === 1
  && fence.kind === expected.kind
  && ['server_protection_pending', 'server_protected_local_persistence_pending'].includes(fence.state)
  && fence.orderId === expected.orderId
  && fence.ecommerceOrderId === expected.ecommerceOrderId
  && fence.licenseIdentity === expected.licenseIdentity
  && fence.tenantOpaqueId === expected.tenantOpaqueId
  && fence.tenantDatabaseName === expected.tenantDatabaseName);

const findOpenCommercialOrderId = (orders, reviewOrderId) => {
  const candidates = new Map(Array.from(orders.entries()).filter(([id]) => id !== reviewOrderId));
  return preferredCommercialOrderId(candidates);
};

const buildExpiredRemoteReviewCandidate = ({ order, licenseIdentity }) => {
  if (!order?.id || order.status !== 'accepted'
    || order.posDraft?.status !== 'prepared'
    || order.stockReservation?.status !== 'expired'
    || !Array.isArray(order.items)) return null;

  const createdAt = order.timestamps?.createdAt || new Date().toISOString();
  return {
    id: `ecom-${order.id}`,
    origin: 'ecommerce',
    ecommerceOrderId: order.id,
    ecommerceOrderCode: order.code || null,
    ecommerceLicenseIdentity: licenseIdentity,
    ecommerceDraftStatus: 'prepared',
    ecommerceClaimToken: null,
    ecommerceOperationalStatus: order.fulfillment?.internalStatus || 'accepted',
    ecommerceConversionStatus: order.posConversion?.status || 'idle',
    ecommerceStockReservationStatus: order.stockReservation.status,
    expectedSubtotal: order.totals?.subtotal ?? 0,
    expectedDeliveryFee: order.totals?.deliveryFee ?? 0,
    expectedDiscountTotal: order.totals?.discountTotal ?? 0,
    expectedTaxTotal: order.totals?.taxTotal ?? 0,
    expectedTotal: order.totals?.total ?? 0,
    currency: order.totals?.currency || 'MXN',
    items: order.items.map((item) => {
      const productId = item.sourceProductId || item.publishedProductId || item.id;
      const lineId = `ecom-${order.id}-${item.id}`;
      return {
        id: productId,
        productId,
        lineId,
        uniqueLineId: lineId,
        ecommerceOrderItemId: item.id,
        productName: item.productName,
        name: item.productName,
        price: item.unitPrice,
        quantity: item.quantity,
        ecommerceSnapshotName: item.productName,
        ecommerceSnapshotPrice: item.unitPrice,
        ecommerceOptions: item.options || {},
        origin: 'ecommerce',
        needsInventoryResolution: true,
        batchId: undefined
      };
    }),
    total: order.totals?.total ?? 0,
    status: SALE_STATUS.OPEN,
    timestamp: createdAt,
    createdAt,
    checkoutDraft: true,
    isSaved: false
  };
};

/**
 * Fence this client's Local writer durably before asking the server to protect
 * an uncertain legacy order. The fence remains if the server response is
 * ambiguous. This never releases a claim/reservation, creates a FIN01 identity,
 * resolves the review, or dispatches a sale.
 */
export async function protectHistoricalEcommerceFinancialReview({ orderId, remoteOrder } = {}) {
  let actorHandle;
  try {
    actorHandle = actorRuntimeController.capture('pos');
    let initial = useActiveOrders.getState().activeOrders.get(orderId);
    let isRemoteCandidate = false;
    const licenseIdentity = getEcommercePosContextIdentity();
    if (!initial && remoteOrder) {
      if (actorHandle.actorType !== 'admin') {
        return { success: false, code: ECOMMERCE_POS_DRAFT_PERMISSION_DENIED };
      }
      if (!remoteOrder.id || orderId !== `ecom-${remoteOrder.id}`) {
        return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
      }
      const refreshed = await getEcommerceOrder({
        licenseDetails: useAppStore.getState().licenseDetails,
        orderId: remoteOrder.id
      });
      actorHandle.assertCurrent('pos');
      if (refreshed?.success !== true || refreshed.order?.id !== remoteOrder.id) {
        return { success: false, code: refreshed?.code || ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
      }
      initial = buildExpiredRemoteReviewCandidate({ order: refreshed.order, licenseIdentity });
      isRemoteCandidate = Boolean(initial);
      if (!initial || initial.id !== orderId) {
        return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
      }
    }
    if (!initial || initial.origin !== 'ecommerce' || !initial.ecommerceOrderId
      || initial.ecommerceCloudAuthorityGeneration) {
      return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
    }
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
    const persistedAtStart = await sales.get(orderId);
    actorHandle.assertCurrent('pos');
    if (!useActiveOrders.getState().activeOrders.has(orderId) && persistedAtStart) {
      if (!matchesReviewOrder(persistedAtStart, initial, licenseIdentity)) {
        return { success: false, code: 'ECOMMERCE_SALE_VERIFICATION_PENDING' };
      }
      initial = persistedAtStart;
      isRemoteCandidate = false;
    }

    let preverifiedRemoteState = null;
    if (isRemoteCandidate) {
      preverifiedRemoteState = await getEcommercePosConversionRemoteState({ order: initial });
      actorHandle.assertCurrent('pos');
      const claimExpiresAt = Date.parse(preverifiedRemoteState.claimExpiresAt || '');
      const expiredPreparedClaim = preverifiedRemoteState.success === true
        && preverifiedRemoteState.orderId === initial.ecommerceOrderId
        && preverifiedRemoteState.orderStatus === 'accepted'
        && preverifiedRemoteState.draftStatus === 'prepared'
        && preverifiedRemoteState.claimOwned === false
        && preverifiedRemoteState.claimValid === false
        && Number.isFinite(claimExpiresAt)
        && claimExpiresAt <= Date.now()
        && ['idle', 'reserved'].includes(preverifiedRemoteState.conversionStatus)
        && !preverifiedRemoteState.convertedSaleId;
      if (!expiredPreparedClaim) {
        return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
      }
    }

    const protectedAt = new Date().toISOString();
    const proposedFence = buildReviewFence({ order: initial, actorHandle, licenseIdentity, createdAt: protectedAt });
    let acquiredFence = null;
    const fenceAcquired = await db.transaction('rw', sales, async () => {
      actorHandle.assertCurrent('pos');
      if (hasCheckoutWriterInFlight(actorHandle)) return false;
      const row = await sales.get(orderId);
      actorHandle.assertCurrent('pos');
      if (row && (!matchesReviewOrder(row, initial, licenseIdentity)
        || row.status !== SALE_STATUS.OPEN
        || row.ecommerceCloudAuthorityGeneration
        || row.ecommerceRemoteConvertedSaleId || row.ecommerceConvertedSaleId
        || row.ecommerceConversionStatus === 'completed'
        || row.ecommerceRemoteConversionStatus === 'completed'
        || row.checkoutFinancialIntentId || row.checkoutFinancialIdempotencyKey
        || (row.ecommerceFinancialReviewGeneration
          && (!existingMarker || row.ecommerceFinancialReviewGeneration !== existingMarker.generation)))) return false;
      const priorFence = row?.ecommerceFinancialReviewFence;
      if (priorFence && !sameFenceOwner(priorFence, proposedFence)) return false;
      acquiredFence = priorFence || proposedFence;
      const updates = {
        status: SALE_STATUS.OPEN,
        origin: 'ecommerce',
        ecommerceOrderId: initial.ecommerceOrderId,
        ecommerceLicenseIdentity: licenseIdentity,
        isLockedForCheckout: true,
        lockedAt: row?.lockedAt || row?.checkoutLockedAt || protectedAt,
        checkoutDraft: row?.checkoutDraft ?? true,
        ecommerceFinancialReviewFence: acquiredFence,
        ecommerceFinancialReviewPersistencePending: true,
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceCheckoutGateCode: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED,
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
    if (!fenceAcquired) return { success: false, code: 'ECOMMERCE_SALE_VERIFICATION_PENDING' };

    useActiveOrders.setState(state => {
      const current = state.activeOrders.get(orderId);
      if (current && (current.origin !== 'ecommerce' || current.id !== initial.id
        || current.ecommerceOrderId !== initial.ecommerceOrderId
        || (current.ecommerceLicenseIdentity && current.ecommerceLicenseIdentity !== licenseIdentity)
        || current.ecommerceCloudAuthorityGeneration)) return state;
      const activeOrders = new Map(state.activeOrders);
      activeOrders.set(orderId, {
        ...(current || initial),
        status: SALE_STATUS.OPEN,
        ecommerceLicenseIdentity: licenseIdentity,
        isLockedForCheckout: true,
        lockedAt: current?.lockedAt || protectedAt,
        ecommerceFinancialReviewFence: acquiredFence,
        ecommerceFinancialReviewPersistencePending: true,
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceCheckoutGateCode: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED,
        ecommerceCheckoutGateMessage: REVIEW_GATE_MESSAGE
      });
      return { activeOrders };
    });

    actorHandle.assertCurrent('pos');
    let protectedState = await protectEcommercePosFinancialReview({ order: initial });
    // An explicit release clears the old claim token and device reference.
    // Retry with a null token only after the original claim failed; PostgreSQL
    // still requires admin authority and verifies that no newer claim exists.
    if (protectedState.code === 'ECOMMERCE_POS_DRAFT_TOKEN_INVALID') {
      const remoteState = preverifiedRemoteState
        || await getEcommercePosConversionRemoteState({ order: initial });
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
      return { success: false, protected: true, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
    }

    const marker = existingMarker || buildReviewMarker({ order: initial, result: protectedState, actorHandle, licenseIdentity, protectedAt });
    let protectedInMemory = false;
    useActiveOrders.setState(state => {
      const current = state.activeOrders.get(orderId);
      if (!current || current.origin !== 'ecommerce'
        || current.ecommerceOrderId !== initial.ecommerceOrderId
        || (current.ecommerceLicenseIdentity && current.ecommerceLicenseIdentity !== licenseIdentity)
        || current.ecommerceClaimToken !== initial.ecommerceClaimToken
        || !sameFenceOwner(current.ecommerceFinancialReviewFence, proposedFence)) return state;
      const activeOrders = new Map(state.activeOrders);
      activeOrders.set(orderId, {
        ...current,
        ecommerceLicenseIdentity: licenseIdentity,
        isLockedForCheckout: true,
        lockedAt: current.lockedAt || protectedAt,
        ecommerceFinancialReviewGeneration: protectedState.generation,
        ecommerceFinancialReviewState: 'review_protected',
        ecommerceFinancialReview: marker,
        ecommerceFinancialReviewFence: { ...acquiredFence, state: 'server_protected_local_persistence_pending' },
        ecommerceFinancialReviewPersistencePending: true,
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceCheckoutGateCode: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED,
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
          && row.ecommerceFinancialReviewGeneration !== protectedState.generation)
        || !sameFenceOwner(row.ecommerceFinancialReviewFence, proposedFence))) return false;

      const lockAt = row?.lockedAt || row?.checkoutLockedAt || protectedAt;
      const updates = {
        isLockedForCheckout: true,
        lockedAt: lockAt,
        checkoutDraft: row?.checkoutDraft ?? true,
        ecommerceFinancialReviewGeneration: protectedState.generation,
        ecommerceFinancialReviewState: 'review_protected',
        ecommerceFinancialReview: marker,
        ecommerceFinancialReviewFence: null,
        ecommerceFinancialReviewPersistencePending: false,
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceCheckoutGateCode: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED,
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
      licenseIdentity,
      serverDeviceId: protectedState.protectedByDeviceRef,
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
        ecommerceFinancialReviewFence: null,
        ecommerceFinancialReviewPersistencePending: false,
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceCheckoutGateCode: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED,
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
export async function restoreProtectedEcommerceFinancialReview({ orderId, financialReview, remoteOrder } = {}) {
  let actorHandle;
  try {
    actorHandle = actorRuntimeController.capture('pos');
    let initial = useActiveOrders.getState().activeOrders.get(orderId);
    const licenseIdentity = getEcommercePosContextIdentity();
    const serverDeviceId = getEcommercePosDeviceIdentity(useAppStore.getState().licenseDetails);
    const ecommerceOrderId = financialReview?.orderId || remoteOrder?.id || initial?.ecommerceOrderId;
    if (!ecommerceOrderId || !licenseIdentity
      || !financialReview || !serverDeviceId
      || financialReview.protectedByDeviceRef !== serverDeviceId
      || financialReview.orderId !== ecommerceOrderId
      || financialReview.ecommerceOrderId !== ecommerceOrderId
      || !financialReview.generation || financialReview.state !== 'review_protected'
      || financialReview.financialMode !== 'unknown'
      || financialReview.dispatchAuthorized !== false
      || financialReview.terminalResolutionAuthorized !== false) {
      return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
    }
    const refreshed = await getEcommerceOrder({
      licenseDetails: useAppStore.getState().licenseDetails,
      orderId: ecommerceOrderId
    });
    actorHandle.assertCurrent('pos');
    const durableReview = refreshed?.order?.financialStatus?.review;
    if (refreshed?.success !== true || refreshed.order?.id !== ecommerceOrderId
      || refreshed.order.financialStatus?.financialState !== 'review_protected'
      || durableReview?.generation !== financialReview.generation
      || durableReview?.state !== 'review_protected'
      || durableReview?.financialMode !== 'unknown') {
      return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
    }
    if (!initial && remoteOrder) {
      if (orderId !== getEcommercePosDraftId(ecommerceOrderId)) {
        return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
      }
      initial = buildExpiredRemoteReviewCandidate({ order: refreshed.order, licenseIdentity });
      if (!initial || initial.id !== orderId) {
        return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
      }
    }
    if (!initial || initial.origin !== 'ecommerce' || !initial.ecommerceOrderId
      || initial.ecommerceOrderId !== ecommerceOrderId || initial.ecommerceCloudAuthorityGeneration) {
      return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
    }
    if (initial.ecommerceFinancialReviewGeneration
      && initial.ecommerceFinancialReviewGeneration !== financialReview.generation) {
      return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
    }
    actorHandle.assertCurrent('pos');

    const protectedAt = financialReview.protectedAt || new Date().toISOString();
    const proposedFence = buildReviewFence({ order: initial, actorHandle, licenseIdentity, createdAt: protectedAt });
    const sales = db.table(STORES.SALES);
    let acquiredFence = null;
    const fenceAcquired = await db.transaction('rw', sales, async () => {
      actorHandle.assertCurrent('pos');
      if (hasCheckoutWriterInFlight(actorHandle)) return false;
      const row = await sales.get(orderId);
      actorHandle.assertCurrent('pos');
      if (row && (!matchesReviewOrder(row, initial, licenseIdentity)
        || row.status !== SALE_STATUS.OPEN
        || row.ecommerceCloudAuthorityGeneration
        || (row.ecommerceFinancialReviewGeneration
          && row.ecommerceFinancialReviewGeneration !== financialReview.generation))) return false;
      const priorFence = row?.ecommerceFinancialReviewFence;
      if (priorFence && !sameFenceOwner(priorFence, proposedFence)) return false;
      acquiredFence = priorFence || proposedFence;
      const updates = {
        status: SALE_STATUS.OPEN,
        origin: 'ecommerce',
        ecommerceOrderId: initial.ecommerceOrderId,
        ecommerceLicenseIdentity: licenseIdentity,
        isLockedForCheckout: true,
        lockedAt: row?.lockedAt || row?.checkoutLockedAt || protectedAt,
        checkoutDraft: row?.checkoutDraft ?? true,
        ecommerceFinancialReviewFence: acquiredFence,
        ecommerceFinancialReviewPersistencePending: true,
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceCheckoutGateCode: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED,
        ecommerceCheckoutGateMessage: REVIEW_GATE_MESSAGE,
        updatedAt: protectedAt
      };
      if (row) {
        if (await sales.update(orderId, updates) !== 1) return false;
      } else {
        await sales.put({
          ...initial, id: orderId, origin: 'ecommerce', status: SALE_STATUS.OPEN,
          ecommerceLicenseIdentity: licenseIdentity, items: normalizeCartItems(initial.items),
          timestamp: initial.createdAt || protectedAt, createdAt: initial.createdAt || protectedAt,
          total: initial.expectedTotal ?? initial.total ?? 0, ...updates
        });
      }
      actorHandle.assertCurrent('pos');
      return true;
    });
    if (!fenceAcquired) return { success: false, code: 'ECOMMERCE_SALE_VERIFICATION_PENDING' };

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
        ecommerceFinancialReviewFence: acquiredFence,
        ecommerceFinancialReviewPersistencePending: true,
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceCheckoutGateCode: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED,
        ecommerceCheckoutGateMessage: REVIEW_GATE_MESSAGE
      });
      markedInMemory = true;
      return { activeOrders };
    });
    if (!markedInMemory) return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };

    const persisted = await db.transaction('rw', sales, async () => {
      actorHandle.assertCurrent('pos');
      if (hasCheckoutWriterInFlight(actorHandle)) return false;
      const row = await sales.get(orderId);
      actorHandle.assertCurrent('pos');
      if (row && (row.origin !== 'ecommerce' || row.ecommerceOrderId !== initial.ecommerceOrderId
        || row.status !== SALE_STATUS.OPEN || row.ecommerceCloudAuthorityGeneration
        || (row.ecommerceFinancialReviewGeneration
          && row.ecommerceFinancialReviewGeneration !== financialReview.generation)
        || !sameFenceOwner(row.ecommerceFinancialReviewFence, proposedFence))) return false;
      const updates = {
        ecommerceLicenseIdentity: licenseIdentity,
        isLockedForCheckout: true,
        lockedAt: row?.lockedAt || row?.checkoutLockedAt || protectedAt,
        checkoutDraft: row?.checkoutDraft ?? true,
        ecommerceFinancialReviewGeneration: financialReview.generation,
        ecommerceFinancialReviewState: 'review_protected',
        ecommerceFinancialReview: marker,
        ecommerceFinancialReviewFence: null,
        ecommerceFinancialReviewPersistencePending: false,
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceCheckoutGateCode: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED,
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
      licenseIdentity,
      serverDeviceId,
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
      activeOrders.set(orderId, { ...current, ecommerceFinancialReviewFence: null,
        ecommerceFinancialReviewPersistencePending: false });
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
