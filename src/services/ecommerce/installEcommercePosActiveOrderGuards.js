import { ECOMMERCE_ALREADY_CONVERTED } from './ecommercePosErrorCodes';
import { useActiveOrders } from '../../hooks/pos/useActiveOrders';
import { useAppStore } from '../../store/useAppStore';
import {
  ECOMMERCE_CONVERSION_STATUS,
  buildEcommerceCheckoutSnapshot,
  getEcommerceCheckoutEligibility
} from './ecommercePosCheckoutConversion';
import {
  beginEcommercePosConversionRemote,
  cancelEcommercePosConversionRemote,
  findEcommerceSale,
  getEcommerceActorIdentity,
  getEcommerceClaimIdentity,
  getEcommercePosConversionRemoteState,
  persistEcommerceCheckoutMetadata,
  updateEcommerceConversionState
} from './ecommercePosConversionService';
import {
  canPrepareEcommercePosDraft,
  getEcommercePosContextIdentity
} from './ecommercePosDraftService';
import {
  ECOMMERCE_INVENTORY_STALE_RESPONSE,
  revalidateEcommerceDraftInventory
} from './ecommercePosInventoryResolution';
import {
  getEcommercePosBlockedResult,
  isEcommercePosDraft,
  isEcommercePosEffectBlocked
} from './ecommercePosDraftGuards';
import {
  LOCAL_TENANT_STATUS,
  canAccessTenantOwnedRuntimeCache,
  localTenantAccessController
} from '../tenant/localTenantPolicy';
import {
  buildEcommerceCheckoutDiagnostic,
  getEcommerceCheckoutAuthority,
  getRemoteOwnershipFailureFields,
  getRemoteOwnershipFailureMessage
} from './ecommercePosOwnershipDiagnostics';

let installed = false;
let tenantGrantUnsubscribe = null;

const REMOVAL_BLOCKED_STATUSES = new Set([
  ECOMMERCE_CONVERSION_STATUS.VALIDATING,
  ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING
]);

const REMOVAL_PRESERVED_STATUSES = new Set([
  ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE,
  ECOMMERCE_CONVERSION_STATUS.SALE_CREATED,
  ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING
]);

const resolveOrder = (orderId, orderSnapshot = null) => {
  if (orderSnapshot) return orderSnapshot;
  const state = useActiveOrders.getState();
  const targetOrderId = orderId || state.currentOrderId;
  return targetOrderId ? state.activeOrders.get(targetOrderId) || null : null;
};

const failLockedEcommerceCheckout = async ({
  orderId,
  code,
  message,
  originalUnlockOrder,
  preserveAttempt = false,
  remoteConversionStatus = 'idle',
  snapshot = null,
  diagnostic = null,
  keepCheckoutLocked = false
}) => {
  updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.ERROR, {
    ecommerceCheckoutGateStatus: 'blocked',
    ecommerceCheckoutGateCode: code,
    ecommerceCheckoutGateMessage: message,
    ecommerceRemoteConversionStatus: remoteConversionStatus,
    ...(diagnostic ? { ecommerceCheckoutDiagnostic: diagnostic } : {}),
    ecommerceCheckoutSnapshot: preserveAttempt ? snapshot : null,
    ...(preserveAttempt ? {} : {
      ecommerceConversionAttemptId: null,
      ecommerceConversionActorIdentity: null,
      ecommerceCanonicalCheckoutAttemptId: null
    }),
    ecommerceConversionError: { code, message }
  });
  if (!keepCheckoutLocked) await originalUnlockOrder(orderId);
  return { success: false, code, reason: message, message };
};

const isSameRemoteReservation = ({ remote, order }) => (
  remote?.conversionStatus === 'reserved'
  && remote?.conversionOwned === true
  && remote?.conversionAttemptId === order?.ecommerceConversionAttemptId
  && remote?.reservedSaleId === order?.id
  && Boolean(order?.ecommerceCheckoutSnapshot?.ecommerceConversionKey)
  && remote?.conversionKey === order.ecommerceCheckoutSnapshot.ecommerceConversionKey
  && (!order.ecommerceCloudAuthorityGeneration || remote.cloudAuthorityGeneration === order.ecommerceCloudAuthorityGeneration)
);

const revalidateLockedEcommerceCheckout = async ({
  orderId,
  originalUnlockOrder
}) => {
  const state = useAppStore.getState();
  let order = resolveOrder(orderId);
  const contextIdentity = getEcommercePosContextIdentity(state);
  const permissionsAllowed = canPrepareEcommercePosDraft(state);

  if (!order || order.ecommerceCheckoutGateStatus !== 'authorized') {
    const blocked = getEcommercePosBlockedResult(order);
    return failLockedEcommerceCheckout({
      orderId,
      code: blocked.code,
      message: blocked.message,
      originalUnlockOrder
    });
  }

  const remote = await getEcommercePosConversionRemoteState({
    order,
    licenseDetails: state.licenseDetails
  });
  if (remote.success === false) {
    const ownershipFailureFields = getRemoteOwnershipFailureFields({ remote, order });
    return failLockedEcommerceCheckout({
      orderId,
      code: remote.code || 'ECOMMERCE_REMOTE_STATE_UNAVAILABLE',
      message: getRemoteOwnershipFailureMessage(ownershipFailureFields)
        || remote.message
        || 'No se pudo comprobar la propiedad remota (remote.success). El pedido permanece protegido.',
      originalUnlockOrder,
      preserveAttempt: true,
      remoteConversionStatus: 'unknown',
      snapshot: order.ecommerceCheckoutSnapshot || null,
      diagnostic: buildEcommerceCheckoutDiagnostic({
        phase: 'checkout_lock_remote_read', order,
        remote, failureFields: ['remote.success'], classification: 'remote_unavailable'
      }),
      keepCheckoutLocked: true
    });
  }

  const authority = getEcommerceCheckoutAuthority({ order, remote, phase: 'begin' });
  const ownershipFailureFields = authority.failureFields;
  if (ownershipFailureFields.length > 0) {
    const reservationIsProtected = remote.conversionStatus !== 'idle';
    return failLockedEcommerceCheckout({
      orderId,
      code: reservationIsProtected
        ? 'ECOMMERCE_POS_CONVERSION_IN_PROGRESS'
        : 'ECOMMERCE_CLAIM_LOST',
      message: getRemoteOwnershipFailureMessage(ownershipFailureFields),
      originalUnlockOrder,
      preserveAttempt: reservationIsProtected,
      remoteConversionStatus: remote.conversionStatus || 'unknown',
      snapshot: order.ecommerceCheckoutSnapshot || null,
      diagnostic: buildEcommerceCheckoutDiagnostic({
        phase: 'checkout_lock_ownership', order, remote, failureFields: ownershipFailureFields,
        classification: authority.classification
      }),
      keepCheckoutLocked: reservationIsProtected
    });
  }

  let existingSale;
  try {
    existingSale = await findEcommerceSale({
      orderId: order.ecommerceOrderId,
      conversionKey: order.ecommerceCheckoutSnapshot?.ecommerceConversionKey
    });
  } catch {
    return failLockedEcommerceCheckout({
      orderId,
      code: 'ECOMMERCE_SALE_READ_FAILED',
      message: 'No se pudo comprobar si el pedido ya tiene una venta registrada.',
      originalUnlockOrder,
      preserveAttempt: remote.conversionStatus === 'reserved',
      remoteConversionStatus: remote.conversionStatus || 'unknown',
      snapshot: order.ecommerceCheckoutSnapshot || null
    });
  }

  if (existingSale || remote.convertedSaleId) {
    const saleId = existingSale?.id || remote.convertedSaleId;
    updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING, {
      ecommerceConvertedSaleId: saleId,
      ecommerceConversionAttemptId: order.ecommerceConversionAttemptId || remote.conversionAttemptId || null,
      ecommerceRemoteConversionStatus: remote.conversionStatus || 'reserved',
      ecommerceCheckoutGateStatus: 'blocked',
      ecommerceCheckoutGateCode: ECOMMERCE_ALREADY_CONVERTED,
      ecommerceCheckoutGateMessage: 'La venta ya existe; solo falta confirmar el pedido online.',
      ecommerceConversionError: null
    });
    await originalUnlockOrder(orderId);
    return {
      success: false,
      code: ECOMMERCE_ALREADY_CONVERTED,
      reason: 'La venta ya existe; no se volverá a cobrar.',
      saleId
    };
  }

  const sameRemoteReservation = isSameRemoteReservation({ remote, order });
  if (remote.conversionStatus === 'reserved' && !sameRemoteReservation) {
    return failLockedEcommerceCheckout({
      orderId,
      code: 'ECOMMERCE_POS_CONVERSION_IN_PROGRESS',
      message: 'Este pedido ya está reservado por otro intento de cobro.',
      originalUnlockOrder,
      preserveAttempt: true,
      remoteConversionStatus: 'reserved',
      snapshot: order.ecommerceCheckoutSnapshot || null
    });
  }

  const inventoryResult = await revalidateEcommerceDraftInventory({ orderId });
  if (
    inventoryResult?.success !== true
    || inventoryResult?.stale === true
    || inventoryResult?.code === ECOMMERCE_INVENTORY_STALE_RESPONSE
  ) {
    return failLockedEcommerceCheckout({
      orderId,
      code: inventoryResult?.code || 'ECOMMERCE_INVENTORY_NOT_READY',
      message: inventoryResult?.stale
        ? 'La orden cambió durante la comprobación. Vuelve a resolver el inventario.'
        : (inventoryResult?.message || 'El inventario cambió. Resuélvelo nuevamente.'),
      originalUnlockOrder
    });
  }

  order = resolveOrder(orderId);
  const eligibilityOrder = {
    ...order,
    ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.IDLE,
    ecommerceConvertedSaleId: null
  };
  const eligibilityContext = {
    contextIdentity,
    permissionsAllowed,
    claimOwned: remote.claimOwned === true && remote.claimValid === true,
    cloudPreparationAuthorized: remote.cloudPreparationAuthorized === true,
    inventoryFresh: true,
    remoteContractVersion: remote.remoteContractVersion,
    remoteConvertedSaleId: remote.convertedSaleId || null,
    conversionInProgress: remote.conversionStatus === 'reserved' && !sameRemoteReservation,
    actorIdentity: getEcommerceActorIdentity(state),
    claimIdentity: getEcommerceClaimIdentity(order)
  };
  const eligibility = getEcommerceCheckoutEligibility(eligibilityOrder, eligibilityContext);
  if (!eligibility.eligible) {
    return failLockedEcommerceCheckout({
      orderId,
      code: eligibility.code,
      message: eligibility.message,
      originalUnlockOrder
    });
  }

  const snapshotResult = buildEcommerceCheckoutSnapshot(eligibilityOrder, eligibilityContext);
  if (!snapshotResult.eligible) {
    return failLockedEcommerceCheckout({
      orderId,
      code: snapshotResult.code,
      message: snapshotResult.message,
      originalUnlockOrder
    });
  }

  if (!order.ecommerceConversionAttemptId) {
    return failLockedEcommerceCheckout({
      orderId,
      code: 'ECOMMERCE_CONVERSION_ATTEMPT_MISSING',
      message: 'No se pudo identificar el intento de cobro.',
      originalUnlockOrder
    });
  }

  updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.VALIDATING, {
    total: snapshotResult.snapshot.expectedTotal,
    ecommerceCheckoutGateStatus: 'authorized',
    ecommerceCheckoutGateCode: null,
    ecommerceCheckoutGateMessage: null,
    ecommerceRemoteContractVersion: remote.remoteContractVersion,
    ecommerceRemoteConversionStatus: sameRemoteReservation ? 'reserved' : 'reserving',
    ecommerceCheckoutSnapshot: snapshotResult.snapshot,
    ecommerceRemoteConversionKey: remote.conversionKey || null,
    ecommerceCheckoutDiagnostic: buildEcommerceCheckoutDiagnostic({
      phase: 'checkout_reservation_acquisition', order, remote,
      failureFields: [], classification: authority.classification
    }),
    ecommerceConversionError: null
  });
  order = resolveOrder(orderId);

  const snapshotPersisted = await persistEcommerceCheckoutMetadata(orderId, order.ecommerceConversionAttemptId);
  if (!snapshotPersisted) {
    return failLockedEcommerceCheckout({
      orderId,
      code: 'ECOMMERCE_CHECKOUT_SNAPSHOT_PERSIST_FAILED',
      message: 'No se pudo guardar la identidad durable del checkout. El cobro no se abrió.',
      originalUnlockOrder,
      snapshot: snapshotResult.snapshot,
      diagnostic: buildEcommerceCheckoutDiagnostic({
        phase: 'checkout_reservation_acquisition', order,
        remote, failureFields: ['durableCheckoutSnapshot'], classification: 'local_persistence_failed'
      })
    });
  }

  let reservation = sameRemoteReservation
    ? {
        success: true,
        remoteContractVersion: remote.remoteContractVersion,
        conversionStatus: 'reserved',
        conversionAttemptId: remote.conversionAttemptId,
        reservedSaleId: remote.reservedSaleId,
        conversionStartedAt: remote.conversionStartedAt,
        conversionKey: remote.conversionKey
      }
    : await beginEcommercePosConversionRemote({
        order,
        attemptId: order.ecommerceConversionAttemptId,
        saleId: order.id,
        conversionKey: snapshotResult.snapshot.ecommerceConversionKey,
        licenseDetails: state.licenseDetails
      });

  if (reservation.success === false) {
    const confirmed = await getEcommercePosConversionRemoteState({
      order,
      licenseDetails: state.licenseDetails
    });
    if (confirmed.success === true && isSameRemoteReservation({ remote: confirmed, order })) {
      reservation = {
        success: true,
        remoteContractVersion: confirmed.remoteContractVersion,
        conversionStatus: confirmed.conversionStatus,
        conversionAttemptId: confirmed.conversionAttemptId,
        reservedSaleId: confirmed.reservedSaleId,
        conversionStartedAt: confirmed.conversionStartedAt,
        conversionKey: confirmed.conversionKey
      };
    } else {
      const remoteStatus = confirmed.success === true
        ? confirmed.conversionStatus
        : 'unknown';
      return failLockedEcommerceCheckout({
        orderId,
        code: reservation.code || 'ECOMMERCE_POS_CONVERSION_RESERVATION_FAILED',
        message: reservation.message || 'No se pudo reservar el pedido para cobro.',
        originalUnlockOrder,
        preserveAttempt: remoteStatus !== 'idle',
        remoteConversionStatus: remoteStatus,
        snapshot: snapshotResult.snapshot,
        diagnostic: buildEcommerceCheckoutDiagnostic({
          phase: 'checkout_reservation_acquisition', order, remote: confirmed,
          failureFields: confirmed.success === true
            ? getEcommerceCheckoutAuthority({ order, remote: confirmed, phase: 'begin' }).failureFields
            : ['remote.success'],
          classification: confirmed.success === true
            ? getEcommerceCheckoutAuthority({ order, remote: confirmed, phase: 'begin' }).classification
            : 'remote_unavailable'
        }),
        keepCheckoutLocked: remoteStatus !== 'idle'
      });
    }
  }

  if (reservation.alreadyCompleted || reservation.convertedSaleId) {
    const saleId = reservation.convertedSaleId || order.id;
    updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING, {
      ecommerceConvertedSaleId: saleId,
      ecommerceRemoteConversionStatus: 'completed',
      ecommerceCheckoutGateStatus: 'blocked',
      ecommerceConversionError: null
    });
    await originalUnlockOrder(orderId);
    return {
      success: false,
      code: ECOMMERCE_ALREADY_CONVERTED,
      reason: 'El pedido ya fue convertido; no se volverá a cobrar.',
      saleId
    };
  }

  // The modal opens only after an authoritative remote state confirms the
  // current claim, attempt, sale and conversion key together.
  const reservationState = sameRemoteReservation
    ? remote
    : await getEcommercePosConversionRemoteState({
      order,
      licenseDetails: state.licenseDetails
    });
  const reservationAuthority = getEcommerceCheckoutAuthority({
    order,
    remote: reservationState,
    phase: 'resume'
  });
  if (!reservationAuthority.authorized || !isSameRemoteReservation({ remote: reservationState, order })) {
    const failureFields = reservationAuthority.failureFields.length
      ? reservationAuthority.failureFields
      : ['conversionReservation'];
    return failLockedEcommerceCheckout({
      orderId,
      code: reservationState.success === false
        ? reservationState.code || 'ECOMMERCE_POS_CONVERSION_VERIFICATION_FAILED'
        : 'ECOMMERCE_POS_CONVERSION_RESERVATION_UNVERIFIED',
      message: getRemoteOwnershipFailureMessage(failureFields)
        || 'No se acreditó la misma reserva de conversión después de iniciarla. El cobro permanece protegido.',
      originalUnlockOrder,
      preserveAttempt: true,
      remoteConversionStatus: reservationState.success === true
        ? reservationState.conversionStatus
        : 'unknown',
      snapshot: snapshotResult.snapshot,
      diagnostic: buildEcommerceCheckoutDiagnostic({
        phase: 'checkout_reservation_acquisition', order, remote: reservationState,
        failureFields, classification: reservationAuthority.classification
      }),
      keepCheckoutLocked: true
    });
  }

  updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.VALIDATING, {
    total: snapshotResult.snapshot.expectedTotal,
    ecommerceRemoteContractVersion: reservationState.remoteContractVersion,
    ecommerceRemoteConversionStatus: reservationState.conversionStatus,
    ecommerceRemoteConversionAttemptId: reservationState.conversionAttemptId,
    ecommerceRemoteReservedSaleId: reservationState.reservedSaleId,
    ecommerceRemoteConversionStartedAt: reservationState.conversionStartedAt,
    ecommerceRemoteConversionKey: reservationState.conversionKey,
    ecommerceRemoteOrderStatus: reservationState.orderStatus,
    ecommerceRemoteDraftStatus: reservationState.draftStatus,
    ecommerceRemoteStateVerifiedAt: new Date().toISOString(),
    ecommerceRemoteClaimOwned: reservationState.claimOwned === true,
    ecommerceRemoteClaimValid: reservationState.claimValid === true,
    ecommerceRemoteConversionOwned: reservationState.conversionOwned === true,
    ecommerceRemoteResponseCode: null,
    ecommerceCheckoutSnapshot: snapshotResult.snapshot,
    ecommerceCheckoutDiagnostic: buildEcommerceCheckoutDiagnostic({
      phase: 'checkout_reservation_acquisition', order, remote: reservationState,
      failureFields: reservationAuthority.failureFields,
      classification: reservationAuthority.classification
    }),
    ecommerceConversionError: null
  });

  const reservationPersisted = await persistEcommerceCheckoutMetadata(orderId, order.ecommerceConversionAttemptId);
  if (!reservationPersisted) {
    return failLockedEcommerceCheckout({
      orderId,
      code: 'ECOMMERCE_CHECKOUT_STATE_PERSIST_FAILED',
      message: 'La reserva remota quedó protegida, pero no se pudo confirmar su snapshot durable. El modal no se abrió.',
      originalUnlockOrder,
      preserveAttempt: true,
      remoteConversionStatus: 'reserved',
      snapshot: snapshotResult.snapshot,
      diagnostic: buildEcommerceCheckoutDiagnostic({
        phase: 'checkout_reservation_acquisition', order, remote: reservationState,
        failureFields: ['durableCheckoutSnapshot'], classification: 'local_persistence_failed'
      }),
      keepCheckoutLocked: true
    });
  }

  return { success: true, ecommerceSnapshot: snapshotResult.snapshot };
};

const hasActiveEcommerceCheckout = (order) => Boolean(
  order?.ecommerceCheckoutInitiationStatus === 'starting'
  || order?.isLockedForCheckout === true
  || Boolean(order?.ecommerceCanonicalCheckoutAttemptId)
  || ['reserving', 'reserved', 'unknown'].includes(order?.ecommerceRemoteConversionStatus)
);

const getEcommerceRemovalGuardResult = (order) => ({
  success: false,
  code: 'ECOMMERCE_CHECKOUT_ACTIVE',
  reason: order?.ecommerceConversionStatus === ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING
    ? 'Cancela el cobro antes de eliminar el pedido.'
    : 'El pedido está iniciando un cobro. Espera a que termine o cancélalo de forma segura.',
  message: order?.ecommerceConversionStatus === ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING
    ? 'Cancela el cobro antes de eliminar el pedido.'
    : 'El pedido está iniciando un cobro. Espera a que termine o cancélalo de forma segura.'
});

const buildImmutableConversionContext = (order) => ({
  localOrderId: order?.id || null,
  ecommerceOrderId: order?.ecommerceOrderId || null,
  attemptId: order?.ecommerceConversionAttemptId || null,
  actorIdentity: order?.ecommerceConversionActorIdentity || null,
  claimToken: order?.ecommerceClaimToken || null,
  conversionKey: order?.ecommerceCheckoutSnapshot?.ecommerceConversionKey || null,
  saleId: order?.id || null,
  orderSnapshot: order ? { ...order } : null
});

const releaseAbortedCheckoutReservation = async ({ order, context }) => {
  if (
    !isEcommercePosDraft(order)
    || order.ecommerceConvertedSaleId
    || !['reserving', 'reserved', 'unknown'].includes(order.ecommerceRemoteConversionStatus)
    || !context?.attemptId
    || !context?.conversionKey
    || !context?.saleId
  ) {
    return { success: true, skipped: true };
  }

  return cancelEcommercePosConversionRemote({
    order: context.orderSnapshot,
    attemptId: context.attemptId,
    saleId: context.saleId,
    conversionKey: context.conversionKey,
    reason: 'checkout_target_changed'
  });
};

const settleAbortedCheckoutAfterUnlock = async ({ orderId, order, context }) => {
  if (
    !isEcommercePosDraft(order)
    || order.ecommerceConversionStatus !== ECOMMERCE_CONVERSION_STATUS.VALIDATING
    || useActiveOrders.getState().currentOrderId === orderId
  ) {
    return { success: true, skipped: true };
  }

  const cancellation = await releaseAbortedCheckoutReservation({ order, context });
  const current = resolveOrder(orderId);
  if (
    !current
    || current.ecommerceConversionAttemptId !== context.attemptId
    || useActiveOrders.getState().currentOrderId === orderId
  ) {
    return { success: true, ignored: true, staleAttempt: true, cancellation };
  }

  const cancellationUncertain = cancellation.success === false && cancellation.skipped !== true;
  updateEcommerceConversionState(
    orderId,
    cancellationUncertain
      ? ECOMMERCE_CONVERSION_STATUS.ERROR
      : ECOMMERCE_CONVERSION_STATUS.IDLE,
    {
      ecommerceCheckoutGateStatus: 'blocked',
      ecommerceCheckoutGateCode: 'ECOMMERCE_CHECKOUT_TARGET_CHANGED',
      ecommerceCheckoutGateMessage: null,
      ecommerceRemoteConversionStatus: cancellationUncertain ? 'reserved' : 'idle',
      ...(cancellationUncertain ? {} : {
        ecommerceCheckoutSnapshot: null,
        ecommerceConversionAttemptId: null,
        ecommerceConversionActorIdentity: null,
        ecommerceCheckoutLockAttemptId: null,
        ecommerceCheckoutLockActorIdentity: null,
        ecommerceCanonicalCheckoutAttemptId: null
      }),
      ecommerceConversionError: cancellationUncertain ? {
        code: cancellation.code || 'ECOMMERCE_RESERVATION_RELEASE_PENDING',
        message: 'La orden cambió y la reserva remota quedó pendiente de recuperación.'
      } : null
    }
  );

  return { success: !cancellationUncertain, cancellation };
};

export function installEcommercePosActiveOrderGuards() {
  if (installed) return;

  if (!tenantGrantUnsubscribe) {
    tenantGrantUnsubscribe = localTenantAccessController.subscribe((tenantState) => {
      if (tenantState.status === LOCAL_TENANT_STATUS.GRANTED) {
        installEcommercePosActiveOrderGuards();
      }
    });
  }

  // The active-order store deliberately rejects public writes until the local
  // tenant is authorized. Keep the guard in that boundary and retry on grant.
  if (!canAccessTenantOwnedRuntimeCache()) return false;

  const initialState = useActiveOrders.getState();
  const originalUpdateOrderItems = initialState.updateOrderItems;
  const originalSaveOrderAsOpen = initialState.saveOrderAsOpen;
  const originalPauseOrder = initialState.pauseOrder;
  const originalCloseOrder = initialState.closeOrder;
  const originalLockOrderForCheckout = initialState.lockOrderForCheckout;
  const originalUnlockOrder = initialState.unlockOrder;
  const originalRemoveOrder = initialState.removeOrder;

  if ([
    originalUpdateOrderItems,
    originalSaveOrderAsOpen,
    originalPauseOrder,
    originalCloseOrder,
    originalLockOrderForCheckout,
    originalUnlockOrder,
    originalRemoveOrder
  ].some((action) => typeof action !== 'function')) return false;

  const unlockOrder = async (orderId, ...args) => {
    const order = resolveOrder(orderId);
    const context = buildImmutableConversionContext(order);
    const result = await originalUnlockOrder(orderId, ...args);
    if (order?.ecommerceCloudAuthorityGeneration) return result;
    if (result?.success === false) return result;

    const cleanup = await settleAbortedCheckoutAfterUnlock({
      orderId,
      order,
      context
    });
    return { ...result, ecommerceCleanup: cleanup };
  };

  const guardedActions = {
    updateOrderItems: (orderId, updater) => {
      const order = resolveOrder(orderId);
      if (isEcommercePosDraft(order)) return false;
      return originalUpdateOrderItems(orderId, updater);
    },
    saveOrderAsOpen: async (orderId, orderSnapshot = null, ...options) => {
      const order = resolveOrder(orderId, orderSnapshot);
      if (isEcommercePosEffectBlocked(order, 'save_open')) return getEcommercePosBlockedResult(order);
      return originalSaveOrderAsOpen(orderId, orderSnapshot, ...options);
    },
    pauseOrder: async (orderId) => {
      const order = resolveOrder(orderId);
      if (isEcommercePosEffectBlocked(order, 'pause')) return getEcommercePosBlockedResult(order);
      return originalPauseOrder(orderId);
    },
    closeOrder: async (orderId, paymentData) => {
      const order = resolveOrder(orderId);
      if (isEcommercePosEffectBlocked(order, 'close')) return getEcommercePosBlockedResult(order);
      return originalCloseOrder(orderId, paymentData);
    },
    lockOrderForCheckout: async (orderId, ...args) => {
      const order = resolveOrder(orderId);
      if (isEcommercePosEffectBlocked(order, 'checkout')) {
        const blocked = getEcommercePosBlockedResult(order);
        return { ...blocked, reason: blocked.message };
      }

      const lockResult = await originalLockOrderForCheckout(orderId, ...args);
      if (!lockResult?.success || !isEcommercePosDraft(order)) return lockResult;

      const ownedAttemptId = args[0]?.checkoutAttemptId || order?.checkoutAttemptId || null;
      const unlockOwnedAttempt = ownedAttemptId
        ? (targetOrderId) => originalUnlockOrder(targetOrderId, { expectedAttemptId: ownedAttemptId })
        : (targetOrderId) => originalUnlockOrder(targetOrderId);
      return revalidateLockedEcommerceCheckout({ orderId, originalUnlockOrder: unlockOwnedAttempt });
    },
    unlockOrder,
    removeOrder: async (orderId) => {
      const order = resolveOrder(orderId);
      const status = order?.ecommerceConversionStatus;

      if (
        isEcommercePosDraft(order)
        && (
          REMOVAL_BLOCKED_STATUSES.has(status)
          || (order.ecommerceCloudAuthorityGeneration && order.ecommerceCloudAuthorityState !== 'cloud_sale_confirmed')
          || (
            !REMOVAL_PRESERVED_STATUSES.has(status)
            && hasActiveEcommerceCheckout(order)
          )
        )
      ) {
        return getEcommerceRemovalGuardResult(order);
      }

      if (isEcommercePosDraft(order) && REMOVAL_PRESERVED_STATUSES.has(status)) {
        return { success: true, preservedForEcommerceConfirmation: true };
      }

      return originalRemoveOrder(orderId);
    }
  };

  try {
    useActiveOrders.setState(guardedActions);
  } catch {
    return false;
  }

  const installedState = useActiveOrders.getState();
  const wrappersApplied = Object.entries(guardedActions)
    .every(([actionName, wrapper]) => installedState[actionName] === wrapper);
  if (!wrappersApplied) return false;

  installed = true;
  return true;
}

export const ensureEcommercePosActiveOrderGuards = () => {
  if (!canAccessTenantOwnedRuntimeCache()) return false;
  return installEcommercePosActiveOrderGuards() === true || installed;
};

export const ecommercePosActiveOrderGuardsInternals = Object.freeze({
  REMOVAL_BLOCKED_STATUSES,
  REMOVAL_PRESERVED_STATUSES,
  resolveOrder,
  failLockedEcommerceCheckout,
  isSameRemoteReservation,
  revalidateLockedEcommerceCheckout,
  hasActiveEcommerceCheckout,
  getEcommerceRemovalGuardResult,
  buildImmutableConversionContext,
  releaseAbortedCheckoutReservation,
  settleAbortedCheckoutAfterUnlock,
  resetForTests: () => {
    tenantGrantUnsubscribe?.();
    tenantGrantUnsubscribe = null;
    installed = false;
  }
});
