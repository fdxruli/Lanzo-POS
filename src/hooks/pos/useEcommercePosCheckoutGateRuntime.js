import {
  ECOMMERCE_ALREADY_CONVERTED,
  ECOMMERCE_POS_CONVERSION_RESERVATION_LOST,
  ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED,
  ECOMMERCE_PREPAYMENT_RESERVATION_UNVERIFIED
} from '../../services/ecommerce/ecommercePosErrorCodes';
import { useActiveOrders } from './useActiveOrders';
import { useAppStore } from '../../store/useAppStore';
import { actorRuntimeController } from '../../services/auth/actorRuntimeController';
import { db, STORES } from '../../services/db/dexie';
import { isParkedEcommerceFinancialReview } from '../../services/financial/checkoutAttemptRecovery';
import { showMessageModal } from '../../services/utils';
import { salesCloudCashierService } from '../../services/salesCloud/salesCloudCashierService';
import {
  ECOMMERCE_CONVERSION_STATUS,
  buildEcommerceCheckoutSnapshot
} from '../../services/ecommerce/ecommercePosCheckoutConversion';
import {
  getEcommerceActorIdentity,
  getEcommerceClaimIdentity,
  updateEcommerceConversionState
} from '../../services/ecommerce/ecommercePosConversionState';
import * as conversionService from '../../services/ecommerce/ecommercePosConversionService';
import { rollbackEcommercePaymentConfirmationBeforeDispatch } from '../../services/ecommerce/ecommercePosPaymentConfirmationRecovery';
import { ensureEcommercePosActiveOrderGuards } from '../../services/ecommerce/installEcommercePosActiveOrderGuards';
import {
  canPrepareEcommercePosDraft,
  getEcommercePosContextIdentity
} from '../../services/ecommerce/ecommercePosDraftService';
import {
  buildEcommerceCheckoutDiagnostic,
  getEcommerceCheckoutAuthority,
  getRemoteOwnershipFailureFields,
  getRemoteOwnershipFailureMessage
} from '../../services/ecommerce/ecommercePosOwnershipDiagnostics';
import {
  ECOMMERCE_INVENTORY_STALE_RESPONSE,
  revalidateEcommerceDraftInventory
} from '../../services/ecommerce/ecommercePosInventoryResolution';
import {
  ECOMMERCE_CHECKOUT_TARGET_CHANGED,
  ECOMMERCE_STALE_CHECKOUT_ATTEMPT,
  buildCheckoutTargetChangedResult,
  buildStaleCheckoutAttemptResult
} from './checkoutTargetIdentity';

const STALE_CHECKOUT_ATTEMPT = ECOMMERCE_STALE_CHECKOUT_ATTEMPT;
const ECOMMERCE_SALE_READ_FAILED = 'ECOMMERCE_SALE_READ_FAILED';
const ECOMMERCE_SALE_VERIFICATION_PENDING = 'ECOMMERCE_SALE_VERIFICATION_PENDING';

const createAttemptId = () => (
  globalThis.crypto?.randomUUID?.()
  || `ecom-checkout-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
);

const getCurrentOrder = () => {
  const activeOrders = useActiveOrders.getState();
  return activeOrders.currentOrderId
    ? activeOrders.activeOrders.get(activeOrders.currentOrderId) || null
    : null;
};

const getOrderById = (orderId) => (
  useActiveOrders.getState().activeOrders.get(orderId) || null
);

const isCheckoutTargetStillActive = ({ orderId, expectedOrigin = 'ecommerce' } = {}) => {
  if (!orderId) return false;
  const state = useActiveOrders.getState();
  const order = state.activeOrders.get(orderId) || null;
  return Boolean(
    order
    && state.currentOrderId === orderId
    && order.id === orderId
    && (!expectedOrigin || order.origin === expectedOrigin)
  );
};

const isAttemptOwner = (orderId, ownedAttemptId) => {
  if (!orderId || !ownedAttemptId) return false;
  const current = getOrderById(orderId);
  return Boolean(current)
    && current.ecommerceConversionAttemptId === ownedAttemptId;
};

const buildStaleAttemptResult = (result = {}) => buildStaleCheckoutAttemptResult(result);

const buildTargetChangedResult = () => buildCheckoutTargetChangedResult({
  expectedOrigin: 'ecommerce'
});

const isTargetChangedResult = (result) => (
  result?.code === ECOMMERCE_CHECKOUT_TARGET_CHANGED
  || result?.code === 'POS_CHECKOUT_TARGET_CHANGED'
  || result?.targetChanged === true
);

const isEcommerceOrder = (order) => order?.origin === 'ecommerce';

const cloudPreparationFailure = (code, message) => {
  showMessageModal(message, null, { type: 'warning' });
  return { success: false, code, message, preserveEcommerceReservation: true };
};

const persistClosedCloudPreparation = async ({ order, actorHandle, terminalResolution }) => {
  const sales = db.table(STORES.SALES);
  const patch = {
    ecommerceCloudAuthorityState: 'cloud_closed_before_binding',
    ecommerceCloudTerminalResolution: terminalResolution,
    ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.ERROR,
    ecommerceCheckoutGateStatus: 'blocked',
    ecommerceCheckoutGateCode: 'ECOMMERCE_CLOUD_PREPARATION_CLOSED',
    ecommerceConversionError: { code: 'ECOMMERCE_CLOUD_PREPARATION_CLOSED' },
    updatedAt: new Date().toISOString()
  };
  const saved = await db.transaction('rw', sales, async () => {
    actorHandle.assertCurrent('pos');
    const row = await sales.get(order.id);
    actorHandle.assertCurrent('pos');
    if (!row || row.origin !== 'ecommerce' || row.id !== order.id
      || row.ecommerceOrderId !== order.ecommerceOrderId
      || row.ecommerceLicenseIdentity !== order.ecommerceLicenseIdentity
      || row.ecommerceCloudAuthorityGeneration !== order.ecommerceCloudAuthorityGeneration
      || row.ecommerceConversionAttemptId !== order.ecommerceConversionAttemptId
      || row.ecommerceConversionActorIdentity !== actorHandle.actorKey
      || row.ecommerceCloudLocalDeviceRef !== actorHandle.deviceRef
      || row.ecommerceCloudTenantOpaqueId !== actorHandle.tenant?.opaqueId
      || row.ecommerceCloudTenantDatabaseName !== actorHandle.tenant?.databaseName
      || row.ecommerceClaimToken !== order.ecommerceClaimToken
      || row.ecommerceCloudAuthorityState !== 'cloud_preparing'
      || row.ecommercePaymentConfirmedAt || row.checkoutFinancialIntentId
      || row.checkoutFinancialIdempotencyKey || row.ecommerceCloudBoundRequestHash) return false;
    await sales.update(order.id, patch);
    actorHandle.assertCurrent('pos');
    return true;
  });
  if (!saved) return false;
  actorHandle.assertCurrent('pos');
  let updated = false;
  useActiveOrders.setState(state => {
    const current = state.activeOrders.get(order.id);
    if (!current || current.ecommerceCloudAuthorityGeneration !== order.ecommerceCloudAuthorityGeneration
      || current.ecommerceConversionAttemptId !== order.ecommerceConversionAttemptId
      || current.ecommerceConversionActorIdentity !== actorHandle.actorKey
      || current.ecommerceCloudLocalDeviceRef !== actorHandle.deviceRef) return state;
    const activeOrders = new Map(state.activeOrders);
    activeOrders.set(order.id, { ...current, ...patch });
    updated = true;
    return { activeOrders };
  });
  return updated;
};

const blockForHistoricalFinancialReview = async ({ orderId, remote } = {}) => {
  if (!remote?.financialReview) return null;
  try {
    const { restoreProtectedEcommerceFinancialReview } = await import('../../services/ecommerce/ecommerceHistoricalReviewProtection');
    await restoreProtectedEcommerceFinancialReview({ orderId, financialReview: remote.financialReview });
  } catch { /* The authenticated server hold remains authoritative. */ }
  const message = 'El servidor conserva una revisión financiera incierta. El pedido sigue protegido y no iniciará otro cobro.';
  showMessageModal(message, null, { type: 'warning' });
  return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED, protected: true, message };
};

const isSameRemoteReservation = (order, remote) => (
  remote?.conversionStatus === 'reserved'
  && remote?.conversionOwned === true
  && remote?.conversionAttemptId === order?.ecommerceConversionAttemptId
  && remote?.reservedSaleId === order?.id
  && (order?.ecommerceCloudAuthorityGeneration
    ? remote.cloudAuthorityGeneration === order.ecommerceCloudAuthorityGeneration
      && remote.conversionKey === `ecommerce:${order.ecommerceOrderId}`
    : Boolean(order?.ecommerceCheckoutSnapshot?.ecommerceConversionKey)
      && remote?.conversionKey === order.ecommerceCheckoutSnapshot.ecommerceConversionKey)
);

const buildEligibilityContext = ({ order, remote, existingSale = null, state = useAppStore.getState() }) => ({
  contextIdentity: getEcommercePosContextIdentity(state),
  permissionsAllowed: canPrepareEcommercePosDraft(state),
  claimOwned: remote?.claimOwned === true && remote?.claimValid === true,
  cloudPreparationAuthorized: remote?.cloudPreparationAuthorized === true,
  inventoryFresh: true,
  remoteContractVersion: remote?.remoteContractVersion || 0,
  remoteConvertedSaleId: remote?.convertedSaleId || null,
  existingSaleId: existingSale?.id || null,
  conversionInProgress: remote?.conversionStatus === 'reserved'
    && !isSameRemoteReservation(order, remote),
  actorIdentity: getEcommerceActorIdentity(state),
  claimIdentity: getEcommerceClaimIdentity(order)
});

const buildSnapshotIgnoringTransientStatus = (order, context) => buildEcommerceCheckoutSnapshot({
  ...order,
  ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.IDLE,
  ecommerceConvertedSaleId: null
}, context);

const buildConversionContext = ({
  order,
  attemptId,
  actorIdentity,
  conversionKey = null
} = {}) => {
  const immutableConversionKey = conversionKey
    || order?.ecommerceCheckoutSnapshot?.ecommerceConversionKey
    || null;

  return {
    localOrderId: order?.id || null,
    ecommerceOrderId: order?.ecommerceOrderId || null,
    attemptId: attemptId || order?.ecommerceConversionAttemptId || null,
    actorIdentity: actorIdentity || order?.ecommerceConversionActorIdentity || null,
    claimToken: order?.ecommerceClaimToken || null,
    conversionKey: immutableConversionKey,
    saleId: order?.id || null,
    orderSnapshot: order ? {
      ...order,
      ecommerceConversionAttemptId: attemptId || order.ecommerceConversionAttemptId || null,
      ecommerceCheckoutSnapshot: immutableConversionKey
        ? {
            ...(order.ecommerceCheckoutSnapshot || {}),
            ecommerceConversionKey: immutableConversionKey
          }
        : (order.ecommerceCheckoutSnapshot || null)
    } : null
  };
};

const releaseRemoteReservationBeforeSale = async ({
  order = null,
  conversionContext = null,
  reason
}) => {
  const context = conversionContext || buildConversionContext({ order });
  const reservationOrder = order || context?.orderSnapshot;

  if (
    !isEcommerceOrder(reservationOrder)
    || reservationOrder.ecommerceConvertedSaleId
    || !context?.attemptId
    || !context?.conversionKey
    || !context?.localOrderId
  ) {
    return { success: true, skipped: true };
  }

  return conversionService.cancelEcommercePosConversionRemote({
    order: reservationOrder,
    attemptId: context.attemptId,
    saleId: context.saleId,
    conversionKey: context.conversionKey,
    reason
  });
};

const hasLocalAttemptOwnership = ({ orderId, ownedAttemptId }) => (
  ownedAttemptId
    ? isAttemptOwner(orderId, ownedAttemptId)
    : isCheckoutTargetStillActive({ orderId })
);

const failBeforeSale = async ({
  orderId,
  code,
  message,
  closeCanonicalCheckout,
  expectedCheckoutAttemptId = null,
  releaseRemoteReservation = false,
  releaseReason = 'failed_before_sale',
  preserveReservation = false,
  remoteConversionStatus = null,
  diagnostic = null,
  ownedAttemptId = null,
  conversionContext = null
}) => {
  let order = getOrderById(orderId);
  let localOwner = hasLocalAttemptOwnership({ orderId, ownedAttemptId });
  if (order?.ecommerceCloudAuthorityGeneration) return localOwner
    ? cloudPreparationFailure(code, message) : buildStaleAttemptResult();

  let cancellation = { success: true, skipped: true };
  if (releaseRemoteReservation) {
    cancellation = await releaseRemoteReservationBeforeSale({
      order,
      conversionContext,
      reason: releaseReason
    });
    localOwner = hasLocalAttemptOwnership({ orderId, ownedAttemptId });
    order = getOrderById(orderId) || order;
  }

  if (!localOwner) return buildStaleAttemptResult({ cancellation });

  if (typeof closeCanonicalCheckout === 'function') {
    const closeResult = await closeCanonicalCheckout({
      expectedOrderId: orderId,
      expectedCheckoutAttemptId
    });
    if (closeResult?.staleAttempt) return buildStaleAttemptResult(closeResult);
    if (!hasLocalAttemptOwnership({ orderId, ownedAttemptId })) {
      return buildStaleAttemptResult(closeResult);
    }
  }

  const cancellationUncertain = cancellation.success === false && cancellation.skipped !== true;
  const mustPreserve = preserveReservation || cancellationUncertain;
  const finalMessage = cancellationUncertain
    ? `${message} La reserva remota quedó pendiente de recuperación.`
    : message;

  if (!hasLocalAttemptOwnership({ orderId, ownedAttemptId })) {
    return buildStaleAttemptResult({ cancellation });
  }

  updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.ERROR, {
    ecommerceCheckoutGateStatus: 'blocked',
    ecommerceCheckoutGateCode: code,
    ecommerceCheckoutGateMessage: finalMessage,
    ecommerceRemoteConversionStatus: mustPreserve ? (remoteConversionStatus || 'reserved') : 'idle',
    ...(diagnostic ? { ecommerceCheckoutDiagnostic: diagnostic } : {}),
    ...(mustPreserve ? {} : {
      ecommerceCheckoutSnapshot: null,
      ecommerceConversionAttemptId: null,
      ecommerceConversionActorIdentity: null,
      ecommerceCheckoutLockAttemptId: null,
      ecommerceCheckoutLockActorIdentity: null,
      ecommerceCanonicalCheckoutAttemptId: null
    }),
    ecommerceConversionError: {
      code: cancellationUncertain ? cancellation.code : code,
      message: finalMessage
    }
  });

  if (hasLocalAttemptOwnership({ orderId, ownedAttemptId })) {
    showMessageModal(finalMessage, null, { type: 'warning' });
  }
  return { success: false, code, message: finalMessage, cancellation };
};

const hasOwnedCheckoutLock = (order, actorIdentity) => (
  order?.isLockedForCheckout === true
  && Boolean(order?.ecommerceConversionAttemptId)
  && order?.ecommerceCheckoutLockAttemptId === order.ecommerceConversionAttemptId
  && order?.ecommerceCheckoutLockActorIdentity === actorIdentity
  && order?.ecommerceConversionActorIdentity === actorIdentity
  && Boolean(order?.ecommerceCanonicalCheckoutAttemptId)
);

const blockCheckoutWithoutInstalledGuards = ({ orderId, order }) => {
  const code = 'ECOMMERCE_POS_GUARDS_NOT_READY';
  const message = 'No se abrió el cobro porque las protecciones del Punto de Venta ecommerce todavía no están instaladas. Verifica la sesión y vuelve a intentarlo.';
  const diagnostic = buildEcommerceCheckoutDiagnostic({
    phase: 'checkout_guard_installation',
    order,
    remote: { success: false, code },
    failureFields: ['ecommercePosActiveOrderGuards'],
    classification: 'protection_not_installed'
  });

  updateEcommerceConversionState(orderId, order.ecommerceConversionStatus || ECOMMERCE_CONVERSION_STATUS.IDLE, {
    ecommerceCheckoutGateStatus: 'blocked',
    ecommerceCheckoutGateCode: code,
    ecommerceCheckoutGateMessage: message,
    ecommerceCheckoutDiagnostic: diagnostic
  });
  showMessageModal(message, null, { type: 'warning' });
  return { success: false, code, message, diagnostic };
};

const markUncertainSaleResult = ({ orderId, code, message, ownedAttemptId = null }) => {
  if (!isAttemptOwner(orderId, ownedAttemptId)) return buildStaleAttemptResult();

  updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.ERROR, {
    ecommerceCheckoutGateStatus: 'blocked',
    ecommerceCheckoutGateCode: code,
    ecommerceCheckoutGateMessage: message,
    ecommerceRemoteConversionStatus: 'reserved',
    ecommerceConversionRecoveryFromStatus: ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE,
    ecommerceConversionError: { code, message }
  });
  if (isAttemptOwner(orderId, ownedAttemptId)) {
    showMessageModal(message, null, { type: 'warning' });
  }
  return { success: false, code, message, saleVerificationPending: true };
};

export function createEcommercePosCheckoutGate({ checkout }) {
  const handleInitiateCheckout = async ({
    expectedOrderId = null,
    expectedOrigin = null
  } = {}) => {
    let order = expectedOrderId ? getOrderById(expectedOrderId) : getCurrentOrder();

    if (!isEcommerceOrder(order)) {
      if (expectedOrigin === 'ecommerce' || expectedOrderId) return buildTargetChangedResult();
      return checkout.handleInitiateCheckout();
    }

    const orderId = expectedOrderId || order.id;
    if (
      order.id !== orderId
      || (expectedOrigin && order.origin !== expectedOrigin)
      || !isCheckoutTargetStillActive({ orderId, expectedOrigin: 'ecommerce' })
    ) {
      return buildTargetChangedResult();
    }


    if (!ensureEcommercePosActiveOrderGuards()) {
      return blockCheckoutWithoutInstalledGuards({ orderId, order });
    }

    if (isParkedEcommerceFinancialReview(order)) {
      const message = 'El pedido conserva una revisión financiera incierta. Permanece protegido y no iniciará otro cobro.';
      showMessageModal(message, null, { type: 'warning' });
      return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED, protected: true, message };
    }

    if (order.ecommerceLocalConfirmationOnly) {
      return { success: false, code: 'ECOMMERCE_CONFIRMATION_PENDING' };
    }

    const recovered = await conversionService.recoverEcommercePosConversion({ orderId });
    if (!isCheckoutTargetStillActive({ orderId })) return buildTargetChangedResult();

    if (recovered?.success === false) {
      const message = recovered.message
        || order.ecommerceConversionError?.message
        || 'No se pudo recuperar el intento anterior de conversión.';
      showMessageModal(message, null, { type: 'warning' });
      return recovered;
    }

    order = getOrderById(orderId);
    if (!order || !isCheckoutTargetStillActive({ orderId })) return buildTargetChangedResult();

    if (
      order.ecommerceConversionStatus === ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING
      || order.ecommerceConversionStatus === ECOMMERCE_CONVERSION_STATUS.SALE_CREATED
      || order.ecommerceConvertedSaleId
    ) {
      const message = 'La venta ya fue registrada. Solo falta confirmar el pedido online.';
      showMessageModal(message, null, { type: 'warning' });
      return { success: false, code: 'ECOMMERCE_CONFIRMATION_PENDING', message };
    }

    const state = useAppStore.getState();
    const remote = await conversionService.getEcommercePosConversionRemoteState({
      order,
      licenseDetails: state.licenseDetails
    });
    if (!isCheckoutTargetStillActive({ orderId })) return buildTargetChangedResult();

    const historicalReviewBlocked = await blockForHistoricalFinancialReview({ orderId, remote });
    if (historicalReviewBlocked) return historicalReviewBlocked;

    if (remote.success === false) {
      return failBeforeSale({
        orderId,
        code: remote.code,
        message: remote.message || 'No se pudo comprobar el pedido online.',
        closeCanonicalCheckout: null
      });
    }

    let existingSale;
    try {
      existingSale = await conversionService.findEcommerceSale({ orderId: order.ecommerceOrderId });
    } catch {
      if (!isCheckoutTargetStillActive({ orderId })) return buildTargetChangedResult();
      return failBeforeSale({
        orderId,
        code: ECOMMERCE_SALE_READ_FAILED,
        message: 'No se pudo comprobar si el pedido ya tiene una venta registrada.',
        closeCanonicalCheckout: null,
        preserveReservation: remote.conversionStatus === 'reserved'
      });
    }
    if (!isCheckoutTargetStillActive({ orderId })) return buildTargetChangedResult();

    if (existingSale || remote.convertedSaleId) {
      const saleId = existingSale?.id || remote.convertedSaleId;
      updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING, {
        ecommerceConvertedSaleId: saleId,
        ecommerceConversionAttemptId: order.ecommerceConversionAttemptId || remote.conversionAttemptId || null,
        ecommerceRemoteConversionStatus: remote.conversionStatus || 'completed',
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceCheckoutGateCode: ECOMMERCE_ALREADY_CONVERTED,
        ecommerceCheckoutGateMessage: 'La venta ya existe; no se volverá a cobrar.',
        ecommerceConversionError: null
      });
      const message = 'La venta ya existe; no se volverá a cobrar. Reintenta únicamente la confirmación online.';
      showMessageModal(message, null, { type: 'warning' });
      return { success: false, code: ECOMMERCE_ALREADY_CONVERTED, saleId, message };
    }

    const lifecycleStatus = order.ecommerceConversionStatus || ECOMMERCE_CONVERSION_STATUS.IDLE;
    if ([
      ECOMMERCE_CONVERSION_STATUS.VALIDATING,
      ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE
    ].includes(lifecycleStatus)) {
      const isVersionedPrepayment = order.ecommerceCheckoutLifecycleVersion === 1
        && !order.ecommercePaymentConfirmedAt
        && [ECOMMERCE_CONVERSION_STATUS.VALIDATING, ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING]
          .includes(lifecycleStatus);
      if (!isVersionedPrepayment) {
        const message = 'El intento conserva su protección, pero no tiene evidencia suficiente para reanudar el cobro. Verifica la operación FIN01 antes de continuar.';
        showMessageModal(message, null, { type: 'warning' });
        return { success: false, code: 'ECOMMERCE_CHECKOUT_LIFECYCLE_INDETERMINATE', message };
      }

      const existingIntent = await conversionService.getEcommerceFinancialIntent(order);
      if (!isCheckoutTargetStillActive({ orderId })) return buildTargetChangedResult();
      if (existingIntent) {
        const message = existingIntent.blocked
          ? 'Hay una intención financiera cuyo actor o identidad no coincide. El pedido sigue protegido; revisa FIN01 con el operador autorizado.'
          : 'FIN01 ya conserva una intención para este pedido. Verifica el recibo antes de continuar; no se creará otra venta.';
        showMessageModal(message, null, { type: 'warning' });
        return { success: false, code: existingIntent.code || 'ECOMMERCE_FINANCIAL_INTENT_EXISTS', message };
      }

      const authority = getEcommerceCheckoutAuthority({ order, remote, phase: 'resume' });
      if (!authority.authorized || !isSameRemoteReservation(order, remote)) {
        const diagnostic = buildEcommerceCheckoutDiagnostic({
          phase: 'prepayment_resume', order, remote,
          failureFields: authority.failureFields.length
            ? authority.failureFields
            : ['conversionReservation'],
          classification: authority.classification
        });
        const message = getRemoteOwnershipFailureMessage(diagnostic.failedFields)
          || 'No se pudo acreditar la reserva de este mismo intento. El pedido permanece protegido.';
        updateEcommerceConversionState(orderId, order.ecommerceConversionStatus, {
          ecommerceCheckoutGateStatus: 'blocked',
          ecommerceCheckoutGateCode: ECOMMERCE_PREPAYMENT_RESERVATION_UNVERIFIED,
          ecommerceCheckoutGateMessage: message,
          ecommerceRemoteConversionStatus: remote.conversionStatus || 'unknown',
          ecommerceRemoteConversionAttemptId: remote.conversionAttemptId || null,
          ecommerceRemoteReservedSaleId: remote.reservedSaleId || null,
          ecommerceRemoteConversionKey: remote.conversionKey || null,
          ecommerceRemoteResponseCode: remote.code || null,
          ecommerceCheckoutDiagnostic: diagnostic
        });
        showMessageModal(message, null, { type: 'warning' });
        return { success: false, code: ECOMMERCE_PREPAYMENT_RESERVATION_UNVERIFIED, message };
      }

      const context = buildEligibilityContext({ order, remote, existingSale: null, state });
      const prepaymentSnapshot = buildSnapshotIgnoringTransientStatus(order, context);
      if (!prepaymentSnapshot.eligible
        || !order.ecommerceCheckoutSnapshot
        || JSON.stringify(prepaymentSnapshot.snapshot) !== JSON.stringify(order.ecommerceCheckoutSnapshot)) {
        const message = 'El snapshot aceptado ya no coincide con el pedido actual. No se abrió otro cobro; verifica el pedido antes de continuar.';
        showMessageModal(message, null, { type: 'warning' });
        return { success: false, code: prepaymentSnapshot.code || 'ECOMMERCE_PREPAYMENT_SNAPSHOT_MISMATCH', message };
      }

      const inventoryResult = await revalidateEcommerceDraftInventory({ orderId });
      if (!isCheckoutTargetStillActive({ orderId })) return buildTargetChangedResult();
      if (inventoryResult?.success !== true || inventoryResult?.stale === true) {
        const message = 'El inventario cambió desde que se preparó el cobro. El intento sigue protegido; resuelve el inventario y verifica antes de continuar.';
        showMessageModal(message, null, { type: 'warning' });
        return { success: false, code: inventoryResult?.code || 'ECOMMERCE_PREPAYMENT_INVENTORY_STALE', message };
      }

      const attemptId = order.ecommerceConversionAttemptId;
      order = getOrderById(orderId);
      if (!order || !isAttemptOwner(orderId, attemptId) || !isCheckoutTargetStillActive({ orderId })
        || !isSameRemoteReservation(order, remote)
        || order.ecommercePaymentConfirmedAt
        || getEcommerceActorIdentity() !== order.ecommerceConversionActorIdentity
        || getEcommercePosContextIdentity() !== order.ecommerceLicenseIdentity) return buildTargetChangedResult();
      updateEcommerceConversionState(orderId, order.ecommerceConversionStatus, {
        ecommerceCheckoutGateStatus: 'authorized',
        ecommerceCheckoutGateCode: null,
        ecommerceCheckoutGateMessage: null
      });
      const canonicalAttemptId = order.ecommerceCanonicalCheckoutAttemptId || order.checkoutAttemptId || null;
      const result = order.isLockedForCheckout === true
        ? await checkout.resumeEcommercePrepayment?.({
          expectedOrderId: orderId,
          expectedCheckoutAttemptId: canonicalAttemptId,
          expectedConversionAttemptId: order.ecommerceConversionAttemptId
        })
        : await checkout.handleInitiateCheckout({
          expectedOrderId: orderId,
          expectedOrigin: 'ecommerce'
        });

      if (result?.success !== true || result.ignored || result.staleAttempt) {
        return result || { success: false, code: 'ECOMMERCE_PREPAYMENT_RESUME_UNAVAILABLE' };
      }
      const latestOrder = getOrderById(orderId);
      if (!latestOrder || !isAttemptOwner(orderId, attemptId) || !isCheckoutTargetStillActive({ orderId })) {
        return buildStaleAttemptResult(result);
      }
      updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING, {
        ecommerceCheckoutLifecycleVersion: 1,
        ecommerceCheckoutGateStatus: 'authorized',
        ecommerceRemoteConversionStatus: 'reserved',
        ecommerceCheckoutLockAttemptId: latestOrder.ecommerceConversionAttemptId,
        ecommerceCheckoutLockActorIdentity: latestOrder.ecommerceConversionActorIdentity,
        ecommerceCanonicalCheckoutAttemptId: result.checkoutAttemptId || canonicalAttemptId,
        ecommerceConversionError: null
      });
      const persisted = await conversionService.persistEcommerceCheckoutMetadata(orderId, latestOrder.ecommerceConversionAttemptId);
      if (!persisted) {
        const message = 'El cobro se reabrió, pero no se pudo persistir su propiedad. Cierra el modal solo si el intento sigue prepayment; de lo contrario verifica FIN01.';
        showMessageModal(message, null, { type: 'warning' });
        return { success: false, code: 'ECOMMERCE_CHECKOUT_STATE_PERSIST_FAILED', message };
      }
      return { ...result, resumed: true };
    }

    const context = buildEligibilityContext({ order, remote, existingSale, state });
    const preflightSnapshot = buildSnapshotIgnoringTransientStatus(order, context);
    if (!preflightSnapshot.eligible) {
      return failBeforeSale({
        orderId,
        code: preflightSnapshot.code,
        message: preflightSnapshot.message,
        closeCanonicalCheckout: null,
        preserveReservation: remote.conversionStatus === 'reserved'
      });
    }

    const attemptId = order.ecommerceCloudAuthorityGeneration ? order.ecommerceConversionAttemptId : createAttemptId();
    const actorIdentity = context.actorIdentity;
    updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.VALIDATING, {
      ecommerceCheckoutLifecycleVersion: 1,
      ecommercePaymentConfirmedAt: null,
      ecommerceConversionAttemptId: attemptId,
      ecommerceConversionActorIdentity: actorIdentity,
      ecommerceCheckoutGateStatus: 'authorized',
      ecommerceCheckoutGateCode: null,
      ecommerceCheckoutGateMessage: null,
      ecommerceRemoteContractVersion: remote.remoteContractVersion,
      ecommerceRemoteConversionStatus: order.ecommerceCloudAuthorityGeneration ? 'reserved' : 'idle',
      ...(order.ecommerceCloudAuthorityGeneration ? { ecommerceCheckoutSnapshot: preflightSnapshot.snapshot } : {}),
      ecommerceSaleExecutionMode: 'unknown',
      ecommerceConversionError: null,
      ecommerceCanonicalCheckoutAttemptId: null
    });

    order = getOrderById(orderId);
    if (!isAttemptOwner(orderId, attemptId) || !isCheckoutTargetStillActive({ orderId })) {
      return buildTargetChangedResult();
    }

    const conversionContext = buildConversionContext({
      order,
      attemptId,
      actorIdentity,
      conversionKey: preflightSnapshot.snapshot.ecommerceConversionKey
    });
    const result = await checkout.handleInitiateCheckout({
      expectedOrderId: orderId,
      expectedOrigin: 'ecommerce'
    });

    if (isTargetChangedResult(result)) return buildTargetChangedResult();
    if (!isAttemptOwner(orderId, attemptId)) return buildStaleAttemptResult(result);
    if (!isCheckoutTargetStillActive({ orderId })) return buildTargetChangedResult();

    order = getOrderById(orderId);
    if (result?.success === true && isEcommerceOrder(order)) {
      updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING, {
        ecommerceCheckoutGateStatus: 'authorized',
        ecommerceRemoteConversionStatus: 'reserved',
        ecommerceCheckoutLockAttemptId: attemptId,
        ecommerceCheckoutLockActorIdentity: actorIdentity,
        ecommerceCanonicalCheckoutAttemptId: result.checkoutAttemptId || null,
        ecommerceConversionError: null
      });
      const persisted = await conversionService.persistEcommerceCheckoutMetadata(orderId, attemptId);
      if (!persisted) {
        const message = 'El pedido quedó bloqueado, pero no se pudo guardar el estado del cobro. No confirmes otro pago; verifica el intento antes de continuar.';
        showMessageModal(message, null, { type: 'warning' });
        return { success: false, code: 'ECOMMERCE_CHECKOUT_STATE_PERSIST_FAILED', message };
      }
      return result;
    }

    if (isEcommerceOrder(order) && !order.ecommerceConvertedSaleId) {
      return failBeforeSale({
        orderId,
        code: result?.code || 'ECOMMERCE_CHECKOUT_START_FAILED',
        message: result?.message || result?.reason || 'No se pudo iniciar el cobro.',
        closeCanonicalCheckout: null,
        expectedCheckoutAttemptId: result?.checkoutAttemptId || null,
        releaseRemoteReservation: ['reserved', 'reserving', 'unknown'].includes(
          order.ecommerceRemoteConversionStatus
        ),
        releaseReason: 'checkout_start_failed',
        ownedAttemptId: attemptId,
        conversionContext
      });
    }
    return result;
  };

  const handleProcessOrder = async (paymentData, paymentOwner = null) => {
    let order = getCurrentOrder();
    if (!isEcommerceOrder(order)) return checkout.handleProcessOrder(paymentData, false, null, paymentOwner);

    const orderId = order.id;
    if (!paymentOwner || (
      paymentOwner.expectedOrderId !== orderId
      || paymentOwner.expectedCheckoutAttemptId !== order.ecommerceCanonicalCheckoutAttemptId
    )) return buildStaleAttemptResult();
    if (order.ecommercePaymentConfirmedAt
      || order.ecommerceConversionStatus === ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE) {
      return cloudPreparationFailure('ECOMMERCE_CLOUD_PAYMENT_REVIEW_REQUIRED', 'El pago ya inició su fase financiera. Verifica FIN01 antes de volver a confirmar.');
    }
    const ownedAttemptId = order.ecommerceConversionAttemptId;
    const expectedCheckoutAttemptId = order.ecommerceCanonicalCheckoutAttemptId;
    const storedSnapshot = order.ecommerceCheckoutSnapshot;
    const state = useAppStore.getState();
    const contextIdentity = getEcommercePosContextIdentity(state);
    const actorIdentity = getEcommerceActorIdentity(state);
    const conversionContext = buildConversionContext({
      order,
      attemptId: ownedAttemptId,
      actorIdentity
    });

    if (!isCheckoutTargetStillActive({ orderId }) || !isAttemptOwner(orderId, ownedAttemptId)) {
      return buildStaleAttemptResult();
    }

    if (!hasOwnedCheckoutLock(order, actorIdentity)) {
      return failBeforeSale({
        orderId,
        code: 'ECOMMERCE_CHECKOUT_LOCK_LOST',
        message: 'El lock de cobro ya no pertenece a este intento.',
        closeCanonicalCheckout: checkout.handlePaymentModalClose,
        expectedCheckoutAttemptId,
        releaseRemoteReservation: true,
        releaseReason: 'checkout_lock_lost',
        ownedAttemptId,
        conversionContext
      });
    }

    if (
      !canPrepareEcommercePosDraft(state)
      || contextIdentity !== order.ecommerceLicenseIdentity
      || actorIdentity !== order.ecommerceConversionActorIdentity
    ) {
      return failBeforeSale({
        orderId,
        code: 'ECOMMERCE_PERMISSION_DENIED',
        message: 'El actor o sus permisos cambiaron durante el cobro.',
        closeCanonicalCheckout: checkout.handlePaymentModalClose,
        expectedCheckoutAttemptId,
        releaseRemoteReservation: true,
        releaseReason: 'actor_or_permission_changed',
        ownedAttemptId,
        conversionContext
      });
    }

    const remote = await conversionService.getEcommercePosConversionRemoteState({
      order,
      licenseDetails: state.licenseDetails
    });
    if (!isAttemptOwner(orderId, ownedAttemptId)) return buildStaleAttemptResult();
    if (!isCheckoutTargetStillActive({ orderId })) return buildTargetChangedResult();

    const historicalReviewBlocked = await blockForHistoricalFinancialReview({ orderId, remote });
    if (historicalReviewBlocked) return historicalReviewBlocked;

    const checkoutAuthority = getEcommerceCheckoutAuthority({ order, remote, phase: 'confirm' });
    const remoteOwnershipFailureFields = checkoutAuthority.failureFields;
    if (remoteOwnershipFailureFields.length > 0) {
      const sameOwnedReservation = isSameRemoteReservation(order, remote);
      const ownershipFailureMessage = getRemoteOwnershipFailureMessage(remoteOwnershipFailureFields);
      const diagnostic = buildEcommerceCheckoutDiagnostic({
        phase: 'payment_confirmation', order, remote,
        failureFields: remoteOwnershipFailureFields,
        classification: checkoutAuthority.classification
      });
      return failBeforeSale({
        orderId,
        code: remote.success === false
          ? remote.code || 'ECOMMERCE_REMOTE_STATE_UNAVAILABLE'
          : (sameOwnedReservation ? 'ECOMMERCE_CLAIM_LOST' : ECOMMERCE_POS_CONVERSION_RESERVATION_LOST),
        message: ownershipFailureMessage || remote.message || 'No se autorizó el cobro. El pedido permanece protegido.',
        closeCanonicalCheckout: checkout.handlePaymentModalClose,
        expectedCheckoutAttemptId,
        releaseRemoteReservation: sameOwnedReservation,
        releaseReason: 'remote_claim_or_reservation_lost',
        preserveReservation: remote.success === false || remote.conversionStatus !== 'idle',
        remoteConversionStatus: remote.success === false ? 'unknown' : remote.conversionStatus,
        diagnostic,
        ownedAttemptId,
        conversionContext
      });
    }

    const inventoryResult = await revalidateEcommerceDraftInventory({ orderId });
    if (!isAttemptOwner(orderId, ownedAttemptId)) return buildStaleAttemptResult();
    if (!isCheckoutTargetStillActive({ orderId })) return buildTargetChangedResult();

    if (
      inventoryResult?.success !== true
      || inventoryResult?.stale === true
      || inventoryResult?.code === ECOMMERCE_INVENTORY_STALE_RESPONSE
    ) {
      return failBeforeSale({
        orderId,
        code: inventoryResult?.code || 'ECOMMERCE_INVENTORY_NOT_READY',
        message: 'El inventario cambió. Resuélvelo nuevamente.',
        closeCanonicalCheckout: checkout.handlePaymentModalClose,
        expectedCheckoutAttemptId,
        releaseRemoteReservation: true,
        releaseReason: 'inventory_changed_before_sale',
        ownedAttemptId,
        conversionContext
      });
    }

    order = getOrderById(orderId);
    if (!order) return buildStaleAttemptResult();

    let existingSale;
    try {
      existingSale = await conversionService.findEcommerceSale({
        orderId: order.ecommerceOrderId,
        conversionKey: storedSnapshot?.ecommerceConversionKey
      });
    } catch {
      if (!isAttemptOwner(orderId, ownedAttemptId)) return buildStaleAttemptResult();
      return failBeforeSale({
        orderId,
        code: ECOMMERCE_SALE_READ_FAILED,
        message: 'No se pudo comprobar si la venta ya fue registrada. No se liberó la reserva remota.',
        closeCanonicalCheckout: checkout.handlePaymentModalClose,
        expectedCheckoutAttemptId,
        preserveReservation: true,
        ownedAttemptId,
        conversionContext
      });
    }
    if (!isAttemptOwner(orderId, ownedAttemptId)) return buildStaleAttemptResult();
    if (!isCheckoutTargetStillActive({ orderId })) return buildTargetChangedResult();

    if (existingSale || remote.convertedSaleId) {
      const saleId = existingSale?.id || remote.convertedSaleId;
      updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING, {
        ecommerceConvertedSaleId: saleId,
        ecommerceRemoteConversionStatus: remote.conversionStatus || 'reserved',
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceConversionError: null
      });
      const closeResult = await checkout.handlePaymentModalClose({
        expectedOrderId: orderId,
        expectedCheckoutAttemptId
      });
      if (closeResult?.staleAttempt) return buildStaleAttemptResult(closeResult);
      return { success: true, saleId, idempotentReplay: true, confirmationPending: true };
    }

    const context = buildEligibilityContext({ order, remote, existingSale, state });
    const snapshotResult = buildSnapshotIgnoringTransientStatus(order, context);
    if (!snapshotResult.eligible) {
      return failBeforeSale({
        orderId,
        code: snapshotResult.code,
        message: snapshotResult.message,
        closeCanonicalCheckout: checkout.handlePaymentModalClose,
        expectedCheckoutAttemptId,
        releaseRemoteReservation: true,
        releaseReason: 'eligibility_changed_before_sale',
        ownedAttemptId,
        conversionContext
      });
    }

    if (!storedSnapshot || JSON.stringify(storedSnapshot) !== JSON.stringify(snapshotResult.snapshot)) {
      return failBeforeSale({
        orderId,
        code: 'ECOMMERCE_INVENTORY_STALE',
        message: 'El pedido o su inventario cambió mientras elegías el pago.',
        closeCanonicalCheckout: checkout.handlePaymentModalClose,
        expectedCheckoutAttemptId,
        releaseRemoteReservation: true,
        releaseReason: 'snapshot_changed_before_sale',
        ownedAttemptId,
        conversionContext
      });
    }

    const ecommercePaymentData = {
      ...paymentData,
      saleDiscount: null,
      discount: null,
      __ecommerceCheckout: {
        origin: 'ecommerce',
        ecommerceOrderId: order.ecommerceOrderId,
        ecommerceOrderCode: order.ecommerceOrderCode || null,
        idempotencyKey: storedSnapshot.ecommerceConversionKey,
        snapshot: storedSnapshot
      }
    };

    let saleExecutionMode = 'unknown';
    let cashierAuthoritySnapshot = null;
    let cashierActorContext = null;
    let cashierDecision = null;
    try {
      cashierActorContext = actorRuntimeController.capture('pos');
      cashierActorContext.assertCurrent('pos');
      cashierAuthoritySnapshot = salesCloudCashierService.captureCashierAuthoritySnapshot?.() || null;
      cashierDecision = await salesCloudCashierService.shouldUseCloudCashierSale({
        paymentData: ecommercePaymentData,
        cart: order.items,
        licenseDetails: state.licenseDetails,
        expectedAuthoritySnapshot: cashierAuthoritySnapshot,
        actorContext: cashierActorContext
      });
      cashierActorContext.assertCurrent('pos');
      saleExecutionMode = cashierDecision?.useCloud
        ? (cashierDecision.mode || 'cloud')
        : 'local';
    } catch (error) {
      if (!isAttemptOwner(orderId, ownedAttemptId)) return buildStaleAttemptResult();
      if (order.ecommerceCloudAuthorityGeneration) {
        return cloudPreparationFailure(error?.code || 'ECOMMERCE_SALE_MODE_VERIFICATION_FAILED',
          'No se pudo validar la autoridad Cloud de esta conversión. El pedido y su reserva permanecen protegidos.');
      }
      return failBeforeSale({
        orderId,
        code: error?.code || 'ECOMMERCE_SALE_MODE_VERIFICATION_FAILED',
        message: 'No se pudo determinar de forma segura cómo registrar la venta.',
        closeCanonicalCheckout: checkout.handlePaymentModalClose,
        expectedCheckoutAttemptId,
        releaseRemoteReservation: true,
        releaseReason: 'sale_mode_verification_failed',
        ownedAttemptId,
        conversionContext
      });
    }
    if (!isAttemptOwner(orderId, ownedAttemptId)) return buildStaleAttemptResult();
    if (!isCheckoutTargetStillActive({ orderId })) return buildTargetChangedResult();

    if (cashierDecision?.authority === 'unavailable'
      || cashierDecision?.blocked === true
      || (cashierDecision?.authority === 'cloud' && cashierDecision?.useCloud !== true)) {
      if (order.ecommerceCloudAuthorityGeneration) {
        return cloudPreparationFailure('ECOMMERCE_FINANCIAL_AUTHORITY_UNAVAILABLE',
          'Esta conversión requiere una autoridad Cloud vigente. El pedido y su reserva permanecen protegidos.');
      }
      return failBeforeSale({
        orderId,
        code: cashierDecision?.authority === 'unavailable'
          ? 'ECOMMERCE_FINANCIAL_AUTHORITY_UNAVAILABLE'
          : 'ECOMMERCE_CLOUD_PAYMENT_MODE_UNSUPPORTED',
        message: 'No se autorizó un modo financiero Local o Cloud para este pedido.',
        closeCanonicalCheckout: checkout.handlePaymentModalClose,
        expectedCheckoutAttemptId,
        releaseRemoteReservation: true,
        releaseReason: 'financial_authority_unavailable',
        ownedAttemptId,
        conversionContext
      });
    }

    try {
      await salesCloudCashierService.assertCashierOperationContextCurrent?.({
        snapshot: cashierDecision?.authoritySnapshot || cashierAuthoritySnapshot,
        deviceId: cashierDecision?.deviceId || null,
        actorContext: cashierActorContext
      });
    } catch (error) {
      if (order.ecommerceCloudAuthorityGeneration) {
        return cloudPreparationFailure(error?.code || 'ECOMMERCE_FINANCIAL_AUTHORITY_STALE',
          'La autoridad Cloud cambió durante la preparación. El pedido y su reserva permanecen protegidos.');
      }
      return failBeforeSale({
        orderId,
        code: error?.code || 'ECOMMERCE_FINANCIAL_AUTHORITY_STALE',
        message: 'La autoridad financiera cambió durante la preparación. No se registró la venta.',
        closeCanonicalCheckout: checkout.handlePaymentModalClose,
        expectedCheckoutAttemptId,
        releaseRemoteReservation: true,
        releaseReason: 'financial_authority_changed',
        ownedAttemptId,
        conversionContext
      });
    }

    const authorizedEcommercePaymentData = {
      ...ecommercePaymentData,
      __financialAuthoritySnapshot: cashierDecision?.authoritySnapshot || cashierAuthoritySnapshot
    };

    if (order.ecommerceCloudAuthorityGeneration && saleExecutionMode !== 'cloud_cashier_inventory') {
      return cloudPreparationFailure('ECOMMERCE_CLOUD_PAYMENT_MODE_UNSUPPORTED',
        'Esta generación requiere un cobro Cloud con inventario. No se registró una venta Local ni un crédito.');
    }

    if (typeof checkout.preparePaymentCashSession !== 'function') {
      return cloudPreparationFailure('ECOMMERCE_CASH_PREFLIGHT_UNAVAILABLE',
        'No se pudo verificar la caja antes del cobro. El pedido y su reserva siguen preparados.');
    }

    let cashPreflight;
    try {
      cashPreflight = await checkout.preparePaymentCashSession(authorizedEcommercePaymentData, paymentOwner);
    } catch (error) {
      return cloudPreparationFailure(error?.code || 'ECOMMERCE_CASH_PREFLIGHT_FAILED',
        'No se pudo verificar la caja antes del cobro. No se confirmó el pago; revisa la caja de esta estación.');
    }
    if (!isAttemptOwner(orderId, ownedAttemptId)) return buildStaleAttemptResult();
    if (!isCheckoutTargetStillActive({ orderId })) return buildTargetChangedResult();
    if (cashPreflight?.success !== true) {
      return cashPreflight || cloudPreparationFailure('ECOMMERCE_CASH_PREFLIGHT_FAILED',
        'No se pudo verificar la caja antes del cobro. No se confirmó el pago.');
    }

    try {
      await salesCloudCashierService.assertCashierOperationContextCurrent?.({
        snapshot: cashierDecision?.authoritySnapshot || cashierAuthoritySnapshot,
        deviceId: cashierDecision?.deviceId || null,
        actorContext: cashierActorContext
      });
      cashierActorContext.assertCurrent('pos');
    } catch (error) {
      return cloudPreparationFailure(error?.code || 'ECOMMERCE_FINANCIAL_AUTHORITY_STALE',
        'La autoridad cambió mientras se verificaba la caja. No se confirmó el pago; el pedido permanece preparado.');
    }

    // Re-read after the asynchronous preflight: a second click cannot replace
    // the confirmed timestamp or begin another payment.
    if (order.ecommerceCloudAuthorityGeneration && getOrderById(orderId)?.ecommercePaymentConfirmedAt) {
      return cloudPreparationFailure('ECOMMERCE_CLOUD_PAYMENT_REVIEW_REQUIRED', 'El pago ya fue confirmado; verifica el intento original.');
    }
    updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE, {
      ecommerceCheckoutLifecycleVersion: 1,
      ecommercePaymentConfirmedAt: new Date().toISOString(),
      ecommerceCheckoutGateStatus: 'authorized',
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceSaleExecutionMode: saleExecutionMode,
      ecommerceConversionRecoveryFromStatus: ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE,
      ecommerceConversionError: null
    });

    const lifecyclePersisted = await conversionService.persistEcommerceCheckoutMetadata(orderId, ownedAttemptId);
    if (!lifecyclePersisted) {
      const message = 'El pago fue confirmado en pantalla, pero el estado durable no se pudo guardar. El pedido sigue protegido y no se envió a registrar.';
      updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.ERROR, {
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceCheckoutGateCode: 'ECOMMERCE_CHECKOUT_STATE_PERSIST_FAILED',
        ecommerceCheckoutGateMessage: message,
        ecommerceConversionRecoveryFromStatus: ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE,
        ecommerceConversionError: {
          code: 'ECOMMERCE_CHECKOUT_STATE_PERSIST_FAILED',
          message
        }
      });
      showMessageModal(message, null, { type: 'warning' });
      return { success: false, code: 'ECOMMERCE_CHECKOUT_STATE_PERSIST_FAILED', message };
    }

    if (!isAttemptOwner(orderId, ownedAttemptId) || !isCheckoutTargetStillActive({ orderId })) {
      return buildStaleAttemptResult();
    }

    try {
      await salesCloudCashierService.assertCashierOperationContextCurrent?.({
        snapshot: cashierDecision?.authoritySnapshot || cashierAuthoritySnapshot,
        deviceId: cashierDecision?.deviceId || null,
        actorContext: cashierActorContext
      });
    } catch (error) {
      return cloudPreparationFailure(error?.code || 'ECOMMERCE_FINANCIAL_AUTHORITY_STALE',
        'La autoridad financiera cambió antes del registro. El pedido y su reserva permanecen protegidos.');
    }

    const saleResult = await checkout.handleProcessOrder(authorizedEcommercePaymentData, false, null, paymentOwner);
    if (!isAttemptOwner(orderId, ownedAttemptId)) return buildStaleAttemptResult(saleResult);

    if (saleResult?.preDispatchPreconditionFailed === true) {
      const latest = getOrderById(orderId);
      const reverted = await rollbackEcommercePaymentConfirmationBeforeDispatch({
        orderId,
        attemptId: ownedAttemptId,
        checkoutAttemptId: expectedCheckoutAttemptId,
        expectedConfirmedAt: latest?.ecommercePaymentConfirmedAt || null,
        expectedLicenseIdentity: latest?.ecommerceLicenseIdentity || null
      });
      if (!isAttemptOwner(orderId, ownedAttemptId)) return buildStaleAttemptResult(saleResult);
      if (reverted?.success !== true) {
        return cloudPreparationFailure('ECOMMERCE_PREPAYMENT_RECOVERY_REQUIRED',
          'La caja cambió antes de enviar el cobro y no se pudo acreditar que FIN01 siga sin intención. Verifica el intento original; no repitas el pago.');
      }
      return { ...saleResult, paymentConfirmationReverted: true };
    }

    if ((saleResult?.success === true || saleResult?.cloudCommitted === true)
      && (saleResult.projectionPending === true
        || saleResult.actorAuthorityPending === true
        || saleResult.financialAuthorityPending === true)) {
      const message = 'Cloud confirmó el cobro, pero todavía no se puede completar con seguridad el registro local o la autoridad de esta sesión. El pedido y su reserva permanecen protegidos para recuperación.';
      return {
        ...markUncertainSaleResult({
          orderId,
          code: 'ECOMMERCE_FINANCIAL_PROJECTION_PENDING',
          message,
          ownedAttemptId
        }),
        financialIntentId: saleResult.financialIntentId || null,
        saleId: saleResult.saleId || null,
        preserveEcommerceReservation: true,
        projectionPending: saleResult.projectionPending === true,
        actorAuthorityPending: saleResult.actorAuthorityPending === true,
        financialAuthorityPending: saleResult.financialAuthorityPending === true
      };
    }

    if (saleResult?.success !== true) {
      const failureCode = saleResult?.errorType || saleResult?.code || 'PROCESS_SALE_FAILED';
      const inventoryChanged = [
        'ECOMMERCE_INVENTORY_CHANGED',
        'STOCK_WARNING',
        'RACE_CONDITION'
      ].includes(failureCode);
      const message = inventoryChanged
        ? 'El inventario cambió. Resuélvelo nuevamente.'
        : (saleResult?.message || 'No se pudo registrar la venta.');

      const latest = getOrderById(orderId);
      if (inventoryChanged && latest && isAttemptOwner(orderId, ownedAttemptId)) {
        useActiveOrders.getState().updateOrder(orderId, {
          ecommerceInventoryStatus: 'conflict',
          ecommerceInventoryResolvedAt: null,
          ecommerceInventoryError: {
            code: 'INVENTORY_CHANGED_DURING_CHECKOUT',
            message,
            occurredAt: new Date().toISOString()
          }
        });
      }

      if (failureCode === ECOMMERCE_SALE_READ_FAILED) {
        markUncertainSaleResult({
          orderId,
          code: ECOMMERCE_SALE_READ_FAILED,
          message: 'No se pudo comprobar si este pedido ya fue cobrado. La reserva se conserva.',
          ownedAttemptId
        });
        return { ...saleResult, preserveEcommerceReservation: true };
      }

      if (saleExecutionMode.startsWith('cloud')) {
        const recovery = await conversionService.recoverEcommercePosConversion({ orderId });
        if (!isAttemptOwner(orderId, ownedAttemptId)) return buildStaleAttemptResult(saleResult);
        if (recovery?.saleVerificationPending) {
          return {
            ...saleResult,
            code: ECOMMERCE_SALE_VERIFICATION_PENDING,
            errorType: ECOMMERCE_SALE_VERIFICATION_PENDING,
            preserveEcommerceReservation: true,
            recovery
          };
        }
        return { ...saleResult, recovery };
      }

      await failBeforeSale({
        orderId,
        code: failureCode,
        message,
        closeCanonicalCheckout: null,
        expectedCheckoutAttemptId,
        releaseRemoteReservation: true,
        releaseReason: inventoryChanged ? 'inventory_changed_during_sale' : 'process_sale_failed',
        ownedAttemptId,
        conversionContext
      });
      return saleResult;
    }

    const saleId = saleResult.saleId;
    order = getOrderById(orderId) || order;
    if (!isAttemptOwner(orderId, ownedAttemptId)) return buildStaleAttemptResult(saleResult);

    updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.SALE_CREATED, {
      ecommerceConvertedSaleId: saleId,
      ecommerceConvertedSaleFolio: saleResult.folio || null,
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceCheckoutGateStatus: 'blocked',
      ecommerceConversionError: null
    });

    const confirmation = await conversionService.completeEcommercePosConversionRemote({
      order,
      saleId,
      attemptId: ownedAttemptId,
      conversionKey: storedSnapshot.ecommerceConversionKey,
      licenseDetails: state.licenseDetails
    });
    if (!isAttemptOwner(orderId, ownedAttemptId)) return buildStaleAttemptResult(saleResult);

    if (confirmation.success === false) {
      updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING, {
        ecommerceConvertedSaleId: saleId,
        ecommerceRemoteConversionStatus: 'reserved',
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceConversionError: {
          code: confirmation.code || 'REMOTE_CONFIRMATION_FAILED',
          message: confirmation.message || 'La venta fue registrada, pero falta confirmar el pedido online.'
        }
      });
      if (isAttemptOwner(orderId, ownedAttemptId)) {
        showMessageModal(
          'La venta fue registrada, pero falta confirmar el pedido online.',
          null,
          { type: 'warning' }
        );
      }
      return { ...saleResult, confirmationPending: true, confirmationError: confirmation };
    }

    const finalization = await conversionService.finalizeEcommerceConversionLocally({ orderId, saleId });
    if (order.ecommerceCloudAuthorityGeneration && finalization?.success !== true) {
      return { ...saleResult, confirmationPending: true, confirmationError: finalization };
    }
    if (getOrderById(orderId)) {
      showMessageModal('Pedido convertido en venta correctamente.', null, { type: 'success' });
    }
    return { ...saleResult, ecommerceConversionCompleted: true };
  };

  const closeEcommerceCheckoutSafely = async ({ closeCanonical, closeArgs = [], reason }) => {
    const order = getCurrentOrder();
    if (!isEcommerceOrder(order) || order.ecommerceConvertedSaleId) {
      return closeCanonical(...closeArgs);
    }

    const orderId = order.id;
    const requestedOwner = closeArgs[0] && typeof closeArgs[0] === 'object' ? closeArgs[0] : {};
    if (reason === 'quick_cash_cancelled' && (
      !requestedOwner.expectedOrderId || !requestedOwner.expectedCheckoutAttemptId
      || requestedOwner.conversionAttemptId !== order.ecommerceConversionAttemptId
      || requestedOwner.actorKey !== getEcommerceActorIdentity()
      || requestedOwner.contextIdentity !== getEcommercePosContextIdentity()
    )) return buildStaleAttemptResult();
    if ((requestedOwner.expectedOrderId && requestedOwner.expectedOrderId !== orderId)
      || (requestedOwner.expectedCheckoutAttemptId
        && requestedOwner.expectedCheckoutAttemptId !== order.ecommerceCanonicalCheckoutAttemptId)) {
      return buildStaleAttemptResult();
    }
    const ownedAttemptId = order.ecommerceConversionAttemptId;
    const expectedCheckoutAttemptId = order.ecommerceCanonicalCheckoutAttemptId;
    const conversionContext = buildConversionContext({
      order,
      attemptId: ownedAttemptId,
      actorIdentity: order.ecommerceConversionActorIdentity
    });

    if (!isAttemptOwner(orderId, ownedAttemptId) || !isCheckoutTargetStillActive({ orderId })) {
      return buildStaleAttemptResult();
    }

    if (order.ecommerceCloudAuthorityGeneration) {
      if (order.ecommercePaymentConfirmedAt) {
        return cloudPreparationFailure('ECOMMERCE_CLOUD_PAYMENT_REVIEW_REQUIRED', 'El pago confirmado permanece protegido; verifica FIN01.');
      }
      const financialIntent = await conversionService.getEcommerceFinancialIntent(order);
      if (financialIntent) {
        return cloudPreparationFailure('ECOMMERCE_CLOUD_PAYMENT_REVIEW_REQUIRED', 'FIN01 conserva una identidad de cobro. Verifica su estado antes de cerrar o reintentar.');
      }
      if (order.ecommerceCloudAuthorityState !== 'cloud_preparing'
        || order.checkoutFinancialIntentId || order.checkoutFinancialIdempotencyKey
        || order.ecommerceCloudBoundRequestHash) {
        return cloudPreparationFailure('ECOMMERCE_CLOUD_PAYMENT_REVIEW_REQUIRED', 'La autoridad Cloud ya no es una preparación sin K/H y permanece protegida.');
      }
      if (!isAttemptOwner(orderId, ownedAttemptId) || !isCheckoutTargetStillActive({ orderId })) return buildStaleAttemptResult();
      const terminal = await conversionService.closeEcommerceCloudPreparation({ order });
      if (terminal?.success !== true) {
        return cloudPreparationFailure(terminal?.code || 'ECOMMERCE_CLOUD_PREPARATION_CLOSE_PENDING', 'No se pudo cerrar la preparación Cloud. Conservamos el pedido y su reserva para reintentar con la misma generación.');
      }
      if (!isAttemptOwner(orderId, ownedAttemptId) || !isCheckoutTargetStillActive({ orderId })) return buildStaleAttemptResult();
      const handle = actorRuntimeController.capture('pos');
      handle.assertCurrent('pos');
      if (!await persistClosedCloudPreparation({ order, actorHandle: handle,
        terminalResolution: terminal.terminalResolution })) {
        return cloudPreparationFailure('ECOMMERCE_CLOUD_PREPARATION_PERSIST_PENDING', 'La autoridad Cloud quedó cerrada, pero no se pudo guardar la prueba local. Reabre el mismo pedido para reconciliarla.');
      }
      if (!isAttemptOwner(orderId, ownedAttemptId) || !isCheckoutTargetStillActive({ orderId })) return buildStaleAttemptResult();
      return closeCanonical({ ...requestedOwner, expectedOrderId: orderId, expectedCheckoutAttemptId }, ...closeArgs.slice(1));
    }

    const prepaymentStatuses = new Set([
      ECOMMERCE_CONVERSION_STATUS.VALIDATING,
      ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING
    ]);
    if (!prepaymentStatuses.has(order.ecommerceConversionStatus) || order.ecommercePaymentConfirmedAt) {
      return {
        success: false,
        code: 'ECOMMERCE_CHECKOUT_NOT_PREPAYMENT',
        message: 'El intento ya pasó a registrar una venta. El cobro permanece protegido; verifica su estado antes de cerrar.'
      };
    }

    const financialIntent = await conversionService.getEcommerceFinancialIntent(order);
    if (financialIntent) {
      return {
        success: false,
        code: 'ECOMMERCE_FINANCIAL_INTENT_EXISTS',
        message: 'FIN01 ya conserva un intento para este pedido. Verifica su recibo antes de cerrar o volver a cobrar.'
      };
    }
    if (!isAttemptOwner(orderId, ownedAttemptId) || !isCheckoutTargetStillActive({ orderId })) {
      return buildStaleAttemptResult();
    }

    const cancellation = await releaseRemoteReservationBeforeSale({
      order,
      conversionContext,
      reason
    });
    if (!isAttemptOwner(orderId, ownedAttemptId)) return buildStaleAttemptResult();

    const result = await closeCanonical({
      ...requestedOwner,
      expectedOrderId: orderId,
      expectedCheckoutAttemptId
    }, ...closeArgs.slice(1));
    if (result?.staleAttempt) return buildStaleAttemptResult(result);
    if (!isAttemptOwner(orderId, ownedAttemptId)) return buildStaleAttemptResult(result);

    const cancellationUncertain = cancellation.success === false && cancellation.skipped !== true;
    updateEcommerceConversionState(
      orderId,
      cancellationUncertain ? ECOMMERCE_CONVERSION_STATUS.ERROR : ECOMMERCE_CONVERSION_STATUS.IDLE,
      {
        ecommerceCheckoutGateStatus: 'blocked',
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
          code: cancellation.code,
          message: 'El pago se cerró, pero falta liberar la reserva remota de conversión.'
        } : null
      }
    );
    return result;
  };

  const handlePaymentModalClose = (...closeArgs) => closeEcommerceCheckoutSafely({
    closeCanonical: checkout.handlePaymentModalClose,
    closeArgs,
    reason: 'payment_cancelled'
  });

  const handleQuickCajaClose = (...closeArgs) => closeEcommerceCheckoutSafely({
    closeCanonical: checkout.handleQuickCajaClose,
    closeArgs,
    reason: 'quick_cash_cancelled'
  });

  const handleQuickCajaSubmit = (opening, owner) => {
    const order = getCurrentOrder();
    if (!isEcommerceOrder(order)) return checkout.handleQuickCajaSubmit(opening, owner);
    if (!owner || owner.expectedOrderId !== order.id
      || owner.expectedCheckoutAttemptId !== order.ecommerceCanonicalCheckoutAttemptId
      || owner.conversionAttemptId !== order.ecommerceConversionAttemptId
      || owner.actorKey !== getEcommerceActorIdentity()
      || owner.contextIdentity !== getEcommercePosContextIdentity()) return buildStaleAttemptResult();

    const isCurrent = () => {
      const current = getCurrentOrder();
      return current?.id === order.id
        && current.checkoutAttemptId === owner.expectedCheckoutAttemptId
        && current.ecommerceConversionAttemptId === owner.conversionAttemptId
        && current.ecommerceClaimToken === order.ecommerceClaimToken
        && current.ecommerceCloudAuthorityGeneration === order.ecommerceCloudAuthorityGeneration
        && !current.ecommercePaymentConfirmedAt
        && getEcommerceActorIdentity() === owner.actorKey
        && getEcommercePosContextIdentity() === owner.contextIdentity;
    };

    return checkout.handleQuickCajaSubmit(opening, owner, async () => {
      if (!isCurrent()) return false;
      const remote = await conversionService.getEcommercePosConversionRemoteState({ order });
      return isCurrent() && !remote.financialReview && !remote.convertedSaleId
        && isSameRemoteReservation(order, remote)
        && getEcommerceCheckoutAuthority({ order, remote, phase: 'resume' }).authorized;
    });
  };

  return {
    ...checkout,
    handleInitiateCheckout,
    handleProcessOrder,
    handlePaymentModalClose,
    handleQuickCajaClose,
    handleQuickCajaSubmit
  };
}

export const ecommercePosCheckoutGateInternals = Object.freeze({
  STALE_CHECKOUT_ATTEMPT,
  createAttemptId,
  getCurrentOrder,
  getOrderById,
  isCheckoutTargetStillActive,
  isAttemptOwner,
  buildStaleAttemptResult,
  buildTargetChangedResult,
  isTargetChangedResult,
  isEcommerceOrder,
  isSameRemoteReservation,
  getRemoteOwnershipFailureFields,
  getRemoteOwnershipFailureMessage,
  buildEligibilityContext,
  buildSnapshotIgnoringTransientStatus,
  buildConversionContext,
  releaseRemoteReservationBeforeSale,
  failBeforeSale,
  hasOwnedCheckoutLock,
  markUncertainSaleResult
});
