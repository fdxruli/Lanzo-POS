import {
  ECOMMERCE_ALREADY_CONVERTED,
  ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED
} from '../../services/ecommerce/ecommercePosErrorCodes';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import PropTypes from 'prop-types';
import {
  CheckCircle2,
  CreditCard,
  LoaderCircle,
  RefreshCw,
  ReceiptText,
  ShieldAlert,
  XCircle
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { actorRuntimeController } from '../../services/auth/actorRuntimeController';
import { ADMIN_ROUTE_PATHS } from '../../router/adminRoutePaths';
import { getEcommerceCheckoutInitiation } from '../../hooks/pos/ecommerceCheckoutInitiationSingleFlight';
import { useActiveOrders } from '../../hooks/pos/useActiveOrders';
import { ECOMMERCE_CHECKOUT_RECOVERY_STATE, getEcommerceCheckoutRecoveryState, isParkedCloudEcommerceReview, isParkedEcommerceFinancialReview, isPendingEcommerceFinancialReviewFence, preferredCommercialOrderId } from '../../services/financial/checkoutAttemptRecovery';
import {
  ECOMMERCE_CONVERSION_STATUS,
  ECOMMERCE_POS_CONVERSION_CONTRACT_VERSION
} from '../../services/ecommerce/ecommercePosCheckoutConversion';
import {
  buildEcommerceCheckoutDiagnostic,
  getEcommerceCheckoutAuthority
} from '../../services/ecommerce/ecommercePosOwnershipDiagnostics';
import {
  ECOMMERCE_REMOTE_CONTRACT_PENDING,
  ECOMMERCE_SALE_VERIFICATION_PENDING,
  cancelExpiredEcommercePrepayment,
  getEcommerceActorIdentity,
  getEcommerceClaimIdentity,
  getEcommercePosConversionRemoteState,
  inspectEcommercePosOrderFinancialState,
  recoverEcommercePosConversion,
  retryEcommerceConversionConfirmation,
  updateEcommerceConversionState
} from '../../services/ecommerce/ecommercePosConversionService';
import { getEcommercePosContextIdentity } from '../../services/ecommerce/ecommercePosDraftService';
import { showConfirmModal, showMessageModal } from '../../services/utils';
import { useAppStore } from '../../store/useAppStore';
import './EcommercePosConversionPanel.css';

const BUSY_STATUSES = new Set([
  ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
  ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE
]);

const CONFIRMATION_STATUSES = new Set([
  ECOMMERCE_CONVERSION_STATUS.SALE_CREATED,
  ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING
]);

const hasLiveCheckoutOwnership = (order = {}, orderId = null) => Boolean(
  getEcommerceCheckoutInitiation(orderId)
  || (
    order.isLockedForCheckout === true
    && Boolean(order.ecommerceCanonicalCheckoutAttemptId)
  )
);

const hasCheckoutModalOwnership = (order, owner) => Boolean(
  owner?.expectedOrderId === order?.id
  && owner?.expectedCheckoutAttemptId
  && order.isLockedForCheckout === true
  && owner.expectedCheckoutAttemptId === order.checkoutAttemptId
  && owner.expectedCheckoutAttemptId === order.ecommerceCanonicalCheckoutAttemptId
  && owner.conversionAttemptId === order.ecommerceConversionAttemptId
  && owner.actorKey === order.ecommerceConversionActorIdentity
  && owner.actorKey === getEcommerceActorIdentity()
  && owner.contextIdentity
  && owner.contextIdentity === order.ecommerceLicenseIdentity
  && owner.contextIdentity === getEcommercePosContextIdentity()
);

const getRemoteVerificationScope = (order = {}) => {
  const actor = actorRuntimeController.getState();
  return {
    orderId: order.id || null,
    cloudGeneration: order.ecommerceCloudAuthorityGeneration || null,
    cloudState: order.ecommerceCloudAuthorityState || null,
    ecommerceOrderId: order.ecommerceOrderId || null,
    ecommerceLicenseIdentity: order.ecommerceLicenseIdentity || null,
    claimIdentity: getEcommerceClaimIdentity(order),
    contextIdentity: getEcommercePosContextIdentity(),
    actorIdentity: getEcommerceActorIdentity(),
    actorGeneration: actor.generation,
    actorSessionId: actor.sessionId,
    actorDevice: actor.deviceRef,
    tenantDatabase: actor.tenant?.databaseName,
    tenantGeneration: actor.tenant?.generation,
    conversionStatus: order.ecommerceConversionStatus || ECOMMERCE_CONVERSION_STATUS.IDLE,
    lifecycleVersion: order.ecommerceCheckoutLifecycleVersion || null,
    paymentConfirmedAt: order.ecommercePaymentConfirmedAt || null,
    conversionAttemptId: order.ecommerceConversionAttemptId || null,
    conversionActorIdentity: order.ecommerceConversionActorIdentity || null,
    conversionKey: order.ecommerceCheckoutSnapshot?.ecommerceConversionKey || null,
    initiationStatus: order.ecommerceCheckoutInitiationStatus || null,
    checkoutAttemptId: order.checkoutAttemptId || null,
    checkoutLocked: order.isLockedForCheckout === true,
    checkoutLockAttemptId: order.ecommerceCheckoutLockAttemptId || null,
    checkoutLockActorIdentity: order.ecommerceCheckoutLockActorIdentity || null,
    canonicalCheckoutAttemptId: order.ecommerceCanonicalCheckoutAttemptId || null,
    remoteStateVerifiedAt: order.ecommerceRemoteStateVerifiedAt || null,
    remoteConversionStatus: order.ecommerceRemoteConversionStatus || 'idle',
    remoteConversionAttemptId: order.ecommerceRemoteConversionAttemptId || null,
    remoteReservedSaleId: order.ecommerceRemoteReservedSaleId || null,
    remoteConversionKey: order.ecommerceRemoteConversionKey || null,
    remoteClaimOwned: order.ecommerceRemoteClaimOwned === true,
    remoteClaimValid: order.ecommerceRemoteClaimValid === true,
    remoteDraftStatus: order.ecommerceRemoteDraftStatus || null,
    gateStatus: order.ecommerceCheckoutGateStatus || null,
    gateCode: order.ecommerceCheckoutGateCode || null
  };
};

const sameRemoteVerificationScope = (expected, order = {}) => {
  const current = getRemoteVerificationScope(order);
  return Object.keys(expected).every((key) => Object.is(expected[key], current[key]));
};

const cloudRemoteFields = (order = {}) => ({
  cloudAuthorityGeneration: order?.ecommerceRemoteCloudAuthorityGeneration,
  cloudAuthorityState: order?.ecommerceRemoteCloudAuthorityState,
  cloudPreparationAuthorized: order?.ecommerceRemoteCloudPreparationAuthorized === true
});

const isSameOwnedRemoteReservation = (order = {}) => {
  const authority = getEcommerceCheckoutAuthority({
    order,
    remote: {
      success: hasVerifiedRemoteState(order),
      ...cloudRemoteFields(order),
      claimOwned: order.ecommerceRemoteClaimOwned,
      claimValid: order.ecommerceRemoteClaimValid,
      draftStatus: order.ecommerceRemoteDraftStatus,
      draftId: order.id,
      conversionStatus: order.ecommerceRemoteConversionStatus || 'unknown',
      conversionOwned: order.ecommerceRemoteConversionOwned,
      conversionAttemptId: order.ecommerceRemoteConversionAttemptId,
      reservedSaleId: order.ecommerceRemoteReservedSaleId,
      conversionKey: order.ecommerceRemoteConversionKey
    },
    phase: 'resume'
  });
  return authority.authorized
    && order.ecommerceRemoteConversionStatus === 'reserved'
    && order.ecommerceRemoteConversionAttemptId === order.ecommerceConversionAttemptId
    && order.ecommerceRemoteReservedSaleId === order.id
    && Boolean(order.ecommerceCheckoutSnapshot?.ecommerceConversionKey)
    && order.ecommerceRemoteConversionKey === order.ecommerceCheckoutSnapshot.ecommerceConversionKey;
};

const STATUS_COPY = Object.freeze({
  [ECOMMERCE_CONVERSION_STATUS.IDLE]: 'Sin iniciar',
  [ECOMMERCE_CONVERSION_STATUS.VALIDATING]: 'Comprobando inventario y pedido…',
  [ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING]: 'Pago pendiente',
  [ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE]: 'Registrando venta…',
  [ECOMMERCE_CONVERSION_STATUS.SALE_CREATED]: 'Venta registrada',
  [ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING]: 'Confirmación online pendiente',
  [ECOMMERCE_CONVERSION_STATUS.COMPLETED]: 'Pedido convertido correctamente',
  [ECOMMERCE_CONVERSION_STATUS.ERROR]: 'Revisión necesaria'
});

const getInventoryCopy = (order = {}) => {
  if (order.ecommerceInventoryStatus === 'ready') return 'Inventario: Listo';
  if (order.ecommerceInventoryStatus === 'conflict') return 'Inventario: Requiere atención';
  return 'Inventario: Pendiente';
};

const OPERATIONAL_STATUS_COPY = Object.freeze({
  accepted: 'Pedido aceptado',
  preparing: 'En preparación',
  ready: 'Listo',
  out_for_delivery: 'En camino',
  completed: 'Completado',
  cancelled: 'Cancelado',
  attention: 'Requiere atención'
});

const getOperationalStatusCopy = (order = {}) => (
  OPERATIONAL_STATUS_COPY[order.ecommerceOperationalStatus] || 'Pedido aceptado'
);

const hasVerifiedRemoteState = (order = {}) => Boolean(order.ecommerceRemoteStateVerifiedAt);

const hasLostRemoteClaim = (order = {}) => {
  if (isParkedEcommerceFinancialReview(order) || isPendingEcommerceFinancialReviewFence(order)) return false;
  if (order.ecommerceCloudAuthorityGeneration) return false;
  const recoveryState = getEcommerceCheckoutRecoveryState(order, {
    liveCheckout: hasLiveCheckoutOwnership(order, order.id)
  });
  if ([
    ECOMMERCE_CHECKOUT_RECOVERY_STATE.ACTIVE_CHECKOUT,
    ECOMMERCE_CHECKOUT_RECOVERY_STATE.FINANCIAL_RESULT_UNCERTAIN,
    ECOMMERCE_CHECKOUT_RECOVERY_STATE.RECEIPT_CONFIRMED_PROJECTION_PENDING,
    ECOMMERCE_CHECKOUT_RECOVERY_STATE.SALE_CONFIRMED_CONVERSION_PENDING,
    ECOMMERCE_CHECKOUT_RECOVERY_STATE.DURABLE_REVIEW,
    ECOMMERCE_CHECKOUT_RECOVERY_STATE.TERMINAL
  ].includes(recoveryState)) return false;
  if (!hasVerifiedRemoteState(order)) return false;
  if (['none', 'released'].includes(order.ecommerceRemoteDraftStatus)) return true;
  return order.ecommerceRemoteClaimOwned === false || order.ecommerceRemoteClaimValid === false;
};

const getRemoteClaimLossMessage = (order = {}) => {
  if (order.ecommerceRemoteDraftStatus === 'released') {
    return 'El pedido aparece liberado en la bandeja. Eso solo describe la reserva ecommerce; verifica la evidencia financiera antes de prepararlo otra vez.';
  }
  if (order.ecommerceRemoteDraftStatus === 'none') {
    return 'El servidor confirma que no hay un claim POS vigente. Esto no verifica qué ocurrió con FIN01; conserva la revisión antes de preparar o cobrar otra vez.';
  }
  const expiresAt = Date.parse(order.ecommerceRemoteClaimExpiresAt || '');
  if (order.ecommerceRemoteClaimValid === false && Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
    return 'La reserva ecommerce venció. El vencimiento no demuestra que el cobro haya tenido rollback; protege la revisión antes de intentar otro cobro.';
  }
  return 'Este dispositivo no acredita una reserva ecommerce vigente. Eso no confirma que se liberó el pedido ni que no exista un efecto financiero.';
};

const getRemoteClaimLossHeading = (order = {}) => {
  if (order.ecommerceRemoteDraftStatus === 'released') return 'Reserva ecommerce liberada';
  if (order.ecommerceRemoteDraftStatus === 'none') return 'Sin claim POS vigente';
  const expiresAt = Date.parse(order.ecommerceRemoteClaimExpiresAt || '');
  if (order.ecommerceRemoteClaimValid === false && Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
    return 'Reserva ecommerce vencida';
  }
  return 'Reserva vencida o no verificada';
};

const getDraftExitState = ({
  order = {},
  isBusy = false,
  isCheckingRemote = false,
  isConfirmationPending = false,
  ownsCheckoutModal = false
} = {}) => {
  if (order.ecommerceCloudAuthorityGeneration) return { claimLost: false, financialReviewProtected: false, canProtectReview: false, canRelease: false };
  const financialReviewProtected = isParkedEcommerceFinancialReview(order)
    || isPendingEcommerceFinancialReviewFence(order);
  const claimLost = hasLostRemoteClaim(order);
  const hasCreatedSale = Boolean(
    order.ecommerceRemoteConvertedSaleId
    || order.ecommerceConvertedSaleId
    || order.ecommerceConversionStatus === ECOMMERCE_CONVERSION_STATUS.COMPLETED
  );
  const checkoutOwned = hasLiveCheckoutOwnership(order, order.id);
  const prepaymentNeedsReconciliation = order.ecommerceCheckoutDiagnostic?.classification === 'prepayment_without_reservation'
    || (order.ecommerceCheckoutLifecycleVersion === 1
      && !order.ecommercePaymentConfirmedAt
      && [ECOMMERCE_CONVERSION_STATUS.VALIDATING, ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING].includes(order.ecommerceConversionStatus));
  const actionBlocked = Boolean(
    isBusy
    || isCheckingRemote
    || isConfirmationPending
    || hasCreatedSale
    || checkoutOwned
    || prepaymentNeedsReconciliation
  );
  return {
    claimLost,
    financialReviewProtected,
    canProtectReview: claimLost && !financialReviewProtected && !isBusy
      && !isCheckingRemote && !isConfirmationPending && !hasCreatedSale && !ownsCheckoutModal,
    canRelease: Boolean(
      !claimLost
      && !actionBlocked
      && order.ecommerceDraftStatus === 'prepared'
      && order.ecommerceRemoteClaimOwned === true
      && order.ecommerceRemoteClaimValid === true
      && order.ecommerceRemoteConversionStatus === 'idle'
    )
  };
};

const getBlockedMessage = (order = {}, {
  isCheckingRemote = false,
  isAcquisitionInProgress = false,
  ownsCheckoutModal = false
} = {}) => {
  if (hasLostRemoteClaim(order)) {
    return getRemoteClaimLossMessage(order);
  }
  if (isParkedEcommerceFinancialReview(order)) {
    return 'El resultado financiero histórico sigue siendo desconocido. El pedido está protegido; no vuelvas a cobrarlo.';
  }
  if (isPendingEcommerceFinancialReviewFence(order)) {
    return 'La protección financiera de este pedido aún se está verificando. El bloqueo local durable impide iniciar otro cobro en este dispositivo.';
  }
  if (order.ecommerceInventoryStatus !== 'ready') {
    return order.ecommerceInventoryError?.message || 'Resuelve el inventario antes de cobrar.';
  }
  if (order.ecommerceCheckoutGateCode === ECOMMERCE_REMOTE_CONTRACT_PENDING) {
    return 'El cobro seguirá bloqueado hasta aplicar y validar el contrato remoto de conversión.';
  }
  if (order.ecommerceCloudAuthorityGeneration) {
    if (order.ecommercePaymentConfirmedAt) return 'El intento financiero permanece protegido. Verifica FIN01 sin volver a cobrar.';
    if (isCheckingRemote) return 'Comprobando autoridad Cloud…';
    if (order.ecommerceRemoteCloudPreparationAuthorized === true
      && order.ecommerceRemoteCloudAuthorityGeneration === order.ecommerceCloudAuthorityGeneration
      && order.ecommerceRemoteCloudAuthorityState === 'cloud_preparing') return null;
    return 'No se ha acreditado la preparación Cloud original. El pedido permanece protegido.';
  }
  if (order.ecommerceRemoteConversionStatus === 'reserved') {
    const localAttempt = order.ecommerceConversionAttemptId;
    const remoteAttempt = order.ecommerceRemoteConversionAttemptId;
    const remoteSale = order.ecommerceRemoteReservedSaleId;
    const localConversionKey = order.ecommerceCheckoutSnapshot?.ecommerceConversionKey;
    const remoteConversionKey = order.ecommerceRemoteConversionKey;
    if ((localAttempt && remoteAttempt && localAttempt !== remoteAttempt)
      || (remoteSale && remoteSale !== order.id)
      || (localConversionKey && remoteConversionKey && localConversionKey !== remoteConversionKey)) {
      return 'La reserva de conversión pertenece a otro intento. Este pedido permanece protegido.';
    }
    if (order.ecommerceRemoteConversionOwned === true) {
      if ((ownsCheckoutModal || isAcquisitionInProgress) && isSameOwnedRemoteReservation(order)
        && order.ecommerceCheckoutGateStatus !== 'blocked'
        && !order.ecommerceConversionError) return null;
      if (!isSameOwnedRemoteReservation(order)) {
        return 'La propiedad de la reserva remota no está acreditada. Este pedido permanece protegido para revisión.';
      }
      return order.ecommerceConversionError?.message
        || 'El cobro se interrumpió.';
    }
    return 'La propiedad de la reserva remota no está acreditada. Este pedido permanece protegido para revisión.';
  }
  if (order.ecommerceRemoteConversionStatus === 'unknown') {
    return 'No se pudo confirmar si la reserva remota fue liberada. El cobro permanece bloqueado.';
  }
  if (order.ecommerceRemoteClaimOwned === false || order.ecommerceRemoteClaimValid === false) {
    return 'La reserva del pedido ya no pertenece a este dispositivo o venció.';
  }
  if (order.ecommerceConversionError?.message) return order.ecommerceConversionError.message;
  if (order.ecommerceCheckoutGateStatus === 'blocked' && order.ecommerceCheckoutGateMessage) {
    return order.ecommerceCheckoutGateMessage;
  }
  if (isCheckingRemote) return 'Comprobando contrato remoto y propiedad del pedido…';
  if (isAcquisitionInProgress) return null;
  if (order.ecommerceCheckoutLifecycleVersion === 1
    && !order.ecommercePaymentConfirmedAt
    && [ECOMMERCE_CONVERSION_STATUS.VALIDATING, ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING].includes(order.ecommerceConversionStatus)
    && hasVerifiedRemoteState(order)) {
    const authority = getEcommerceCheckoutAuthority({
      order,
      remote: {
        success: true,
        ...cloudRemoteFields(order),
        claimOwned: order.ecommerceRemoteClaimOwned,
        claimValid: order.ecommerceRemoteClaimValid,
        draftStatus: order.ecommerceRemoteDraftStatus,
        draftId: order.id,
        conversionStatus: order.ecommerceRemoteConversionStatus || 'unknown',
        conversionOwned: order.ecommerceRemoteConversionOwned,
        conversionAttemptId: order.ecommerceRemoteConversionAttemptId,
        reservedSaleId: order.ecommerceRemoteReservedSaleId,
        conversionKey: order.ecommerceRemoteConversionKey,
        code: order.ecommerceRemoteResponseCode
      },
      phase: 'resume'
    });
    if (!authority.authorized) {
      return `No se puede reanudar este intento porque falló la comprobación remota: ${authority.failureFields.join(', ')}. El pedido permanece protegido.`;
    }
  }
  return order.ecommerceCheckoutGateMessage || order.ecommerceConversionError?.message || null;
};

export default function EcommercePosConversionPanel({
  order,
  onCheckout,
  onDraftRemoved,
  checkoutModalOwner = null
}) {
  const navigate = useNavigate();
  const licenseDetails = useAppStore((state) => state.licenseDetails);
  const [isCheckingRemote, setIsCheckingRemote] = useState(false);
  const [isRetrying, setIsRetrying] = useState(false);
  const [draftAction, setDraftAction] = useState(null);
  const [parkingEligibility, setParkingEligibility] = useState(null);
  const [financialInspection, setFinancialInspection] = useState(null);
  const checkSequenceRef = useRef(0);
  const orderId = order?.id || null;

  const conversionStatus = order?.ecommerceConversionStatus || ECOMMERCE_CONVERSION_STATUS.IDLE;
  const isConfirmationPending = CONFIRMATION_STATUSES.has(conversionStatus)
    || Boolean(order?.ecommerceConvertedSaleId);
  const hasLiveInitiation = Boolean(getEcommerceCheckoutInitiation(orderId));
  const isStarting = hasLiveInitiation && (
    order?.ecommerceCheckoutInitiationStatus === 'starting'
    || conversionStatus === ECOMMERCE_CONVERSION_STATUS.VALIDATING
  );
  const ownsCheckoutModal = hasCheckoutModalOwnership(order, checkoutModalOwner);
  const isBusy = isStarting || BUSY_STATUSES.has(conversionStatus);
  const prepaymentAuthority = useMemo(() => getEcommerceCheckoutAuthority({
    order,
    remote: {
      success: hasVerifiedRemoteState(order),
      ...cloudRemoteFields(order),
      claimOwned: order?.ecommerceRemoteClaimOwned,
      claimValid: order?.ecommerceRemoteClaimValid,
      draftStatus: order?.ecommerceRemoteDraftStatus,
      draftId: order?.id,
      conversionStatus: order?.ecommerceRemoteConversionStatus || 'unknown',
      conversionOwned: order?.ecommerceRemoteConversionOwned,
      conversionAttemptId: order?.ecommerceRemoteConversionAttemptId,
      reservedSaleId: order?.ecommerceRemoteReservedSaleId,
      conversionKey: order?.ecommerceRemoteConversionKey,
      code: order?.ecommerceRemoteResponseCode
    },
    phase: 'resume'
  }), [order]);
  const canResumePrepayment = Boolean(
    order?.ecommerceCheckoutLifecycleVersion === 1
    && !order?.ecommercePaymentConfirmedAt
    && [ECOMMERCE_CONVERSION_STATUS.VALIDATING, ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING].includes(conversionStatus)
    && order?.ecommerceConversionAttemptId
    && order?.ecommerceConversionActorIdentity === getEcommerceActorIdentity()
    && order?.ecommerceLicenseIdentity === getEcommercePosContextIdentity()
    && !order?.ecommerceRemoteConvertedSaleId
    && prepaymentAuthority.authorized
    && order?.ecommerceCheckoutSnapshot?.ecommerceConversionKey
    && !order?.ecommerceConvertedSaleId
    && !isCheckingRemote
    && !hasLiveInitiation
    && !ownsCheckoutModal
  );
  const canCancelExpiredPrepayment = Boolean(!ownsCheckoutModal && !hasLiveInitiation && !isCheckingRemote
    && order?.ecommerceCheckoutLifecycleVersion === 1 && !order.ecommercePaymentConfirmedAt
    && !order.ecommerceConvertedSaleId && !order.ecommerceCloudAuthorityGeneration
    && !order.checkoutSaleTimestamp && !order.checkoutFinancialIntentId && !order.checkoutFinancialIdempotencyKey
    && [ECOMMERCE_CONVERSION_STATUS.VALIDATING, ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING].includes(conversionStatus)
    && order.ecommerceConversionActorIdentity === getEcommerceActorIdentity()
    && order.ecommerceLicenseIdentity === getEcommercePosContextIdentity()
    && order.ecommerceRemoteClaimOwned === true && order.ecommerceRemoteClaimValid === false
    && Date.parse(order.ecommerceRemoteClaimExpiresAt) <= Date.now()
    && order.ecommerceRemoteConversionOwned === true
    && order.ecommerceRemoteConversionAttemptId === order.ecommerceConversionAttemptId
    && order.ecommerceRemoteReservedSaleId === orderId
    && Boolean(order.ecommerceCheckoutSnapshot?.ecommerceConversionKey)
    && order.ecommerceRemoteConversionKey === order.ecommerceCheckoutSnapshot.ecommerceConversionKey
    && hasVerifiedRemoteState(order));
  const recoveryState = getEcommerceCheckoutRecoveryState(order, {
    liveCheckout: hasLiveInitiation || ownsCheckoutModal
  });
  const requiresFinancialVerification = Boolean(
    !isParkedEcommerceFinancialReview(order)
    && !isConfirmationPending
    && ([
      ECOMMERCE_CHECKOUT_RECOVERY_STATE.FINANCIAL_RESULT_UNCERTAIN,
      ECOMMERCE_CHECKOUT_RECOVERY_STATE.RECEIPT_CONFIRMED_PROJECTION_PENDING
    ].includes(recoveryState)
      || (order?.ecommerceCloudAuthorityGeneration && order?.ecommercePaymentConfirmedAt)
      || (conversionStatus === ECOMMERCE_CONVERSION_STATUS.ERROR
        && order?.ecommerceConversionError?.code === ECOMMERCE_SALE_VERIFICATION_PENDING))
  );

  const parkingAttempt = order?.checkoutAttemptId;
  const parkingCandidate = Boolean(order?.ecommerceCloudAuthorityGeneration && order?.ecommercePaymentConfirmedAt
    && parkingAttempt && requiresFinancialVerification && !isParkedCloudEcommerceReview(order)
    && !ownsCheckoutModal && !hasLiveInitiation && !isRetrying && !isCheckingRemote);
  useEffect(() => {
    let cancelled = false;
    setFinancialInspection(null);
    setParkingEligibility(null);
    if (parkingCandidate) {
      void import('../../services/ecommerce/ecommerceCloudReviewParking').then(({ reviewCloudEcommerceParking }) => reviewCloudEcommerceParking({ orderId, attemptId: parkingAttempt })).catch(() => ({ success: false })).then(result => {
        if (!cancelled) setParkingEligibility({ ...result, orderId, attemptId: parkingAttempt });
      });
    }
    return () => { cancelled = true; };
  }, [parkingCandidate, orderId, parkingAttempt, conversionStatus]);

  useEffect(() => {
    setFinancialInspection(null);
  }, [orderId, order?.ecommerceFinancialReviewGeneration]);

  const handleParkReview = async () => {
    if (!parkingCandidate || draftAction || !parkingEligibility?.success
      || parkingEligibility.orderId !== orderId || parkingEligibility.attemptId !== parkingAttempt) return;
    setDraftAction('park_review');
    try {
      const { reviewCloudEcommerceParking } = await import('../../services/ecommerce/ecommerceCloudReviewParking');
      const result = await reviewCloudEcommerceParking({ orderId, attemptId: parkingAttempt, inspectOnly: false });
      if (!result.success) {
        setParkingEligibility(null);
        showMessageModal('No se pudo acreditar el apartamiento. El pedido sigue protegido (' + result.code + ').', null, { type: 'warning' });
      }
    } catch {
      setParkingEligibility(null);
      showMessageModal('No se pudo verificar el apartamiento. El pedido sigue protegido.', null, { type: 'warning' });
    } finally { setDraftAction(null); }
  };

  const verifyRemoteState = useCallback(async () => {
    if (!orderId) return null;
    const liveOrder = useActiveOrders.getState().activeOrders.get(orderId);
    if (!liveOrder || liveOrder.origin !== 'ecommerce') return null;
    const verificationScope = getRemoteVerificationScope(liveOrder);

    const checkSequence = checkSequenceRef.current + 1;
    checkSequenceRef.current = checkSequence;
    setIsCheckingRemote(true);

    const result = await getEcommercePosConversionRemoteState({
      order: liveOrder,
      licenseDetails
    });
    if (checkSequenceRef.current !== checkSequence) return { ...result, stale: true };

    const latestOrder = useActiveOrders.getState().activeOrders.get(orderId);
    if (!latestOrder || latestOrder.origin !== 'ecommerce') {
      setIsCheckingRemote(false);
      return result;
    }
    const isCurrentVerification = () => {
      const { currentOrderId, activeOrders } = useActiveOrders.getState();
      const current = activeOrders.get(orderId);
      return checkSequenceRef.current === checkSequence
        && (currentOrderId === undefined || currentOrderId === orderId)
        && current?.origin === 'ecommerce'
        && sameRemoteVerificationScope(verificationScope, current);
    };
    if (!isCurrentVerification()) {
      setIsCheckingRemote(false);
      return { ...result, stale: true };
    }

    if (result.success === true && result.financialReview) {
      const { restoreProtectedEcommerceFinancialReview } = await import('../../services/ecommerce/ecommerceHistoricalReviewProtection');
      if (!isCurrentVerification()) {
        if (checkSequenceRef.current === checkSequence) setIsCheckingRemote(false);
        return { ...result, stale: true };
      }
      const restored = await restoreProtectedEcommerceFinancialReview({ orderId, financialReview: result.financialReview });
      if (!restored.success && isCurrentVerification()) {
        updateEcommerceConversionState(orderId, latestOrder.ecommerceConversionStatus, {
          ecommerceCheckoutGateStatus: 'blocked',
          ecommerceCheckoutGateCode: restored.code || ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED,
          ecommerceCheckoutGateMessage: 'El servidor conserva una revisión financiera incierta. No se iniciará otro cobro.'
        });
      }
      if (checkSequenceRef.current === checkSequence) setIsCheckingRemote(false);
      return { ...result, historicalReviewRestored: restored.success === true, restorationCode: restored.code || null };
    }

    if (result.success === false) {
      const diagnostic = buildEcommerceCheckoutDiagnostic({
        phase: 'panel_remote_verification', order: latestOrder, remote: result,
        failureFields: ['remote.success'], classification: 'remote_unavailable'
      });
      updateEcommerceConversionState(orderId, latestOrder.ecommerceConversionStatus, {
        ecommerceRemoteContractVersion: result.remoteContractVersion || 0,
        ...(latestOrder.ecommerceCloudAuthorityGeneration ? {
          ecommerceRemoteCloudAuthorityGeneration: null,
          ecommerceRemoteCloudAuthorityState: null,
          ecommerceRemoteCloudPreparationAuthorized: false
        } : {}),
        ecommerceRemoteDraftStatus: null,
        ecommerceRemoteStateVerifiedAt: null,
        ecommerceRemoteClaimOwned: false,
        ecommerceRemoteClaimValid: false,
        ecommerceRemoteClaimExpiresAt: null,
        ecommerceRemoteConversionStatus: 'unknown',
        ecommerceRemoteConversionKey: null,
        ecommerceRemoteResponseCode: result.code || null,
        ecommerceCheckoutDiagnostic: diagnostic,
        ecommerceRemoteConversionOwned: false,
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceCheckoutGateCode: result.code || ECOMMERCE_REMOTE_CONTRACT_PENDING,
        ecommerceCheckoutGateMessage: result.message || 'No se pudo comprobar el contrato remoto.'
      });
      setIsCheckingRemote(false);
      return result;
    }

    const isPrepayment = latestOrder.ecommerceCheckoutLifecycleVersion === 1
      && !latestOrder.ecommercePaymentConfirmedAt
      && [ECOMMERCE_CONVERSION_STATUS.VALIDATING, ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING].includes(latestOrder.ecommerceConversionStatus);
    const authority = getEcommerceCheckoutAuthority({ order: latestOrder, remote: result, phase: isPrepayment ? 'resume' : 'begin' });
    const keepsAuthority = isPrepayment && authority.authorized
      && result.conversionStatus === 'reserved' && !result.convertedSaleId
      && latestOrder.ecommerceCheckoutGateStatus === 'authorized'
      && verificationScope.actorIdentity === latestOrder.ecommerceConversionActorIdentity
      && verificationScope.contextIdentity === latestOrder.ecommerceLicenseIdentity;
    const diagnostic = buildEcommerceCheckoutDiagnostic({
      phase: isPrepayment ? 'panel_prepayment_verification' : 'panel_remote_verification',
      order: latestOrder, remote: result, failureFields: authority.failureFields,
      classification: authority.classification
    });
    updateEcommerceConversionState(orderId, latestOrder.ecommerceConversionStatus, {
      ecommerceRemoteContractVersion: result.remoteContractVersion || 0,
      ...(latestOrder.ecommerceCloudAuthorityGeneration ? {
        ecommerceRemoteCloudAuthorityGeneration: result.cloudAuthorityGeneration || null,
        ecommerceRemoteCloudAuthorityState: result.cloudAuthorityState || null,
        ecommerceRemoteCloudPreparationAuthorized: result.cloudPreparationAuthorized === true
      } : {}),
      ecommerceRemoteOrderStatus: result.orderStatus || null,
      ecommerceRemoteDraftStatus: result.draftStatus || null,
      ecommerceRemoteStateVerifiedAt: new Date().toISOString(),
      ecommerceRemoteClaimOwned: result.claimOwned === true,
      ecommerceRemoteClaimValid: result.claimValid === true,
      ecommerceRemoteClaimExpiresAt: result.claimExpiresAt || null,
      ecommerceRemoteConversionStatus: result.conversionStatus || 'idle',
      ecommerceRemoteConversionOwned: result.conversionOwned === true,
      ecommerceRemoteConversionAttemptId: result.conversionAttemptId || null,
      ecommerceRemoteReservedSaleId: result.reservedSaleId || null,
      ecommerceRemoteConversionStartedAt: result.conversionStartedAt || null,
      ecommerceRemoteConversionKey: result.conversionKey || null,
      ecommerceRemoteResponseCode: result.code || null,
      ecommerceRemoteConvertedSaleId: result.convertedSaleId || null,
      ecommerceCheckoutDiagnostic: diagnostic,
      ecommerceCheckoutGateStatus: keepsAuthority ? 'authorized' : 'blocked',
      ecommerceCheckoutGateCode: keepsAuthority ? null : result.convertedSaleId
        ? ECOMMERCE_ALREADY_CONVERTED
        : (result.conversionStatus === 'reserved'
          ? 'ECOMMERCE_POS_CONVERSION_IN_PROGRESS'
          : null),
      ecommerceCheckoutGateMessage: keepsAuthority ? null : result.convertedSaleId
        ? 'La venta ya existe; solo falta confirmar el pedido online.'
        : (result.conversionStatus === 'reserved'
          ? 'Este pedido conserva una reserva remota de conversión.'
          : null)
    });
    setIsCheckingRemote(false);
    return result;
  }, [licenseDetails, orderId]);

  useEffect(() => {
    if (!orderId || order?.origin !== 'ecommerce') return undefined;
    let active = true;

    const recoverAndVerify = async () => {
      const liveOrder = useActiveOrders.getState().activeOrders.get(orderId);
      if (!liveOrder || liveOrder.origin !== 'ecommerce') return;
      if (isParkedEcommerceFinancialReview(liveOrder)) return;

      // Recovery can change the reservation, so leave it to interrupted attempts.
      if (ownsCheckoutModal || getEcommerceCheckoutInitiation(orderId)) return;

      // Read the tenant-scoped review before legacy recovery can make a
      // transition. A remotely protected historical order is read-only.
      const preflight = await verifyRemoteState();
      if (!active || !preflight || preflight.stale) return;
      if (preflight.financialReview || isParkedEcommerceFinancialReview(
        useActiveOrders.getState().activeOrders.get(orderId)
      )) return;

      const orderBeforeRecovery = useActiveOrders.getState().activeOrders.get(orderId);
      const statusBeforeRecovery = orderBeforeRecovery?.ecommerceConversionStatus || ECOMMERCE_CONVERSION_STATUS.IDLE;
      const recovery = await recoverEcommercePosConversion({ orderId });
      if (!active) return;

      const latestOrder = useActiveOrders.getState().activeOrders.get(orderId);
      const latestStatus = latestOrder?.ecommerceConversionStatus || ECOMMERCE_CONVERSION_STATUS.IDLE;
      // The first remote read is required before recovery so a historical
      // server hold cannot be missed. A second read is useful only when
      // recovery actually changed the order's state.
      if (recovery?.changed !== true && latestStatus === statusBeforeRecovery) return;
      if (
        latestOrder
        && latestOrder.ecommerceInventoryStatus === 'ready'
        && !CONFIRMATION_STATUSES.has(latestStatus)
        && latestStatus !== ECOMMERCE_CONVERSION_STATUS.COMPLETED
      ) {
        await verifyRemoteState();
      }
    };

    recoverAndVerify();
    return () => {
      active = false;
      checkSequenceRef.current += 1;
    };
  }, [orderId, order?.origin, order?.ecommerceInventoryResolvedAt, order?.ecommerceInventoryStatus,
    ownsCheckoutModal, verifyRemoteState]);

  useEffect(() => {
    if (!orderId || order?.origin !== 'ecommerce') return undefined;

    const revalidateOnResume = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const liveOrder = useActiveOrders.getState().activeOrders.get(orderId);
      if (!liveOrder || liveOrder.origin !== 'ecommerce') return;
      if (isParkedEcommerceFinancialReview(liveOrder)) return;
      if (ownsCheckoutModal || getEcommerceCheckoutInitiation(orderId)) return;
      void verifyRemoteState();
    };

    window.addEventListener('focus', revalidateOnResume);
    document.addEventListener('visibilitychange', revalidateOnResume);
    return () => {
      window.removeEventListener('focus', revalidateOnResume);
      document.removeEventListener('visibilitychange', revalidateOnResume);
    };
  }, [orderId, order?.origin, ownsCheckoutModal, verifyRemoteState]);

  const checkoutEnabled = useMemo(() => (
    order?.ecommerceDraftStatus === 'prepared'
    && !isParkedEcommerceFinancialReview(order)
    && order?.ecommerceInventoryStatus === 'ready'
    && order?.ecommerceRemoteContractVersion >= ECOMMERCE_POS_CONVERSION_CONTRACT_VERSION
    && (order?.ecommerceCloudAuthorityGeneration
      ? order.ecommerceRemoteCloudPreparationAuthorized === true
        && order.ecommerceRemoteCloudAuthorityGeneration === order.ecommerceCloudAuthorityGeneration
        && order.ecommerceRemoteCloudAuthorityState === 'cloud_preparing'
        && !order.ecommercePaymentConfirmedAt
        && order.isLockedForCheckout !== true
      : order?.ecommerceRemoteClaimOwned === true
        && order?.ecommerceRemoteClaimValid === true
        && order?.ecommerceRemoteConversionStatus === 'idle')
    && !order?.ecommerceRemoteConvertedSaleId
    && !order?.ecommerceConvertedSaleId
    && !isConfirmationPending
    && !isBusy
    && !isCheckingRemote
  ), [isBusy, isCheckingRemote, isConfirmationPending, order]);

  const draftExitState = useMemo(() => getDraftExitState({
    order,
    isBusy,
    isCheckingRemote,
    isConfirmationPending,
    ownsCheckoutModal
  }), [isBusy, isCheckingRemote, isConfirmationPending, ownsCheckoutModal, order]);
  const blockedMessage = getBlockedMessage(order, {
    isCheckingRemote,
    isAcquisitionInProgress: isStarting,
    ownsCheckoutModal
  });
  const panelHeading = draftExitState.claimLost
    ? getRemoteClaimLossHeading(order)
    : (draftExitState.financialReviewProtected
      ? 'Revisión histórica protegida'
    : (ownsCheckoutModal
      ? 'Cobro en curso'
      : (isStarting
        ? 'Iniciando cobro…'
        : (isConfirmationPending
          ? 'Confirmación pendiente'
          : (requiresFinancialVerification
            ? 'Verificando FIN01'
            : (isCheckingRemote
              ? 'Comprobando propiedad…'
              : (canResumePrepayment
                ? 'Reanudar cobro'
                : (checkoutEnabled ? 'Listo para cobrar' : 'Revisión necesaria'))))))));

  const handleRetryConfirmation = async () => {
    if (isRetrying || !orderId) return;
    setIsRetrying(true);
    try {
      await retryEcommerceConversionConfirmation({ orderId });
    } finally {
      setIsRetrying(false);
    }
  };

  const handleRecoverFinancialAttempt = async () => {
    if (isRetrying || !orderId || isParkedEcommerceFinancialReview(order)) return;
    const confirmed = await showConfirmModal(
      'Primero se consultará el recibo original. Solo si la intención sigue en PREPARED, no tuvo intentos de despacho y FIN01 responde NOT_FOUND, se reanudará el mismo pedido con su clave y solicitud originales.',
      {
        title: 'Verificar o recuperar FIN01',
        type: 'warning',
        confirmButtonText: 'Verificar intento original',
        cancelButtonText: 'Volver'
      }
    );
    if (!confirmed) return;
    setIsRetrying(true);
    try {
      const result = await recoverEcommercePosConversion({
        orderId,
        explicitReceiptOnly: true,
        allowPreparedFirstDispatch: true
      });
      if (result?.success === false) {
        showMessageModal(result.message || 'FIN01 no confirmó el resultado. El pedido permanece protegido.', null, { type: 'warning' });
      }
    } finally {
      setIsRetrying(false);
    }
  };

  const handleProtectHistoricalReview = async () => {
    if (!draftExitState.canProtectReview || ownsCheckoutModal || draftAction || !orderId) return;
    const confirmed = await showConfirmModal(
      'El resultado financiero no está confirmado. Esta acción protegerá el pedido sin liberar su reserva ni iniciar o resolver una venta. Después podrás continuar en un carrito independiente.',
      {
        title: 'Dejar pendiente y continuar vendiendo',
        type: 'warning',
        confirmButtonText: 'Proteger y continuar',
        cancelButtonText: 'Volver'
      }
    );
    if (!confirmed) return;

    setDraftAction('protect_review');
    try {
      const { protectHistoricalEcommerceFinancialReview } = await import('../../services/ecommerce/ecommerceHistoricalReviewProtection');
      const result = await protectHistoricalEcommerceFinancialReview({ orderId });
      if (result.protected === true) {
        showMessageModal('El servidor protegió la revisión, pero falta persistir la protección local. No continúes este pedido ni repitas el cobro; restaura la protección desde este terminal autorizado.', null, { type: 'warning' });
        return;
      }
      if (!result.success) {
        const suffix = result.code ? ` (${result.code})` : '';
        showMessageModal(`No se pudo proteger la revisión. El pedido permanece bloqueado mientras se verifica el estado${suffix}.`, null, { type: 'warning' });
        return;
      }
      showMessageModal('Revisión protegida con resultado financiero desconocido. No se liberó la reserva ni se inició otro cobro. Ya puedes continuar en el carrito comercial independiente.', null, { type: 'success' });
    } finally {
      setDraftAction(null);
    }
  };

  const handleInspectHistoricalReview = async () => {
    if (!draftExitState.financialReviewProtected || draftAction || !orderId) return;
    setDraftAction('inspect_review');
    setFinancialInspection(null);
    try {
      const activeOrder = useActiveOrders.getState().activeOrders.get(orderId);
      if (!activeOrder || !isParkedEcommerceFinancialReview(activeOrder)) return;
      const result = await inspectEcommercePosOrderFinancialState({
        order: {
          id: activeOrder.ecommerceOrderId,
          posDraft: {
            draftId: activeOrder.id,
            claimToken: activeOrder.ecommerceClaimToken
          }
        },
        licenseDetails
      });
      setFinancialInspection(result);
    } catch {
      setFinancialInspection({
        classification: 'indeterminate',
        message: 'No se pudo consultar FIN01. El pedido permanece protegido y no se iniciará otro cobro.'
      });
    } finally {
      setDraftAction(null);
    }
  };

  const handleRepairHistoricalReview = async () => {
    if (!draftExitState.financialReviewProtected
      || order.ecommerceFinancialReviewPersistencePending !== true
      || draftAction || !orderId) return;
    setDraftAction('persist_review');
    try {
      const { protectHistoricalEcommerceFinancialReview } = await import('../../services/ecommerce/ecommerceHistoricalReviewProtection');
      const result = await protectHistoricalEcommerceFinancialReview({ orderId });
      if (!result.success) {
        showMessageModal('No se confirmó la protección financiera en el servidor. Este dispositivo conserva la valla local durable para impedir otro cobro en este pedido; vuelve a intentar la verificación. Las ventas independientes siguen disponibles.', null, { type: 'warning' });
        return;
      }
      showMessageModal('La protección financiera incierta quedó guardada localmente. Puedes continuar en otra orden comercial.', null, { type: 'success' });
    } finally {
      setDraftAction(null);
    }
  };

  const handleContinueCommercially = () => {
    const state = useActiveOrders.getState();
    const commercialOrderId = preferredCommercialOrderId(state.activeOrders);
    if (commercialOrderId) {
      state.switchOrder(commercialOrderId);
    } else if (!state.createOrder()) {
      showMessageModal('No hay espacio para otra orden comercial. Termina la orden activa sin modificar esta revisión protegida.', null, { type: 'warning' });
      return;
    }
    navigate(ADMIN_ROUTE_PATHS.pos);
  };

  const handleCancelExpiredPrepayment = async () => {
    if (!canCancelExpiredPrepayment || draftAction) return;
    setDraftAction('cancel_expired_prepayment');
    try {
      const confirmed = await showConfirmModal('El intento se cancelará solo si se puede comprobar que el pago quedó pendiente y que la reserva pertenece a esta terminal.', {
        title: 'Cancelar intento vencido', type: 'warning',
        confirmButtonText: 'Cancelar intento', cancelButtonText: 'Volver'
      });
      if (!confirmed) return;
      const result = await cancelExpiredEcommercePrepayment({
        orderId, conversionAttemptId: order.ecommerceConversionAttemptId
      });
      if (result.success !== true) {
        showMessageModal(result.message || 'La reserva sigue protegida. Verifica el pedido desde la terminal autorizada.', null, { type: 'warning' });
        return;
      }
      if (result.draftReleased) onDraftRemoved?.();
      showMessageModal(result.draftReleased
        ? 'Intento cancelado. El pedido sigue aceptado y se puede preparar de nuevo desde la bandeja.'
        : 'Intento cancelado. Consulta el pedido en la bandeja para verificar su asignación.', null, { type: 'success' });
    } finally {
      setDraftAction(null);
    }
  };

  const handleReleaseDraft = async () => {
    if (!draftExitState.canRelease || draftAction || !orderId) return;
    const confirmed = await showConfirmModal(
      'El pedido seguirá aceptado en la bandeja y podrá prepararse nuevamente. No se registrará ninguna venta.',
      {
        title: 'Liberar pedido del Punto de Venta',
        type: 'warning',
        confirmButtonText: 'Liberar del POS',
        cancelButtonText: 'Volver'
      }
    );
    if (!confirmed) return;

    const liveOrder = useActiveOrders.getState().activeOrders.get(orderId);
    if (!liveOrder || liveOrder.origin !== 'ecommerce') return;
    if (hasLiveCheckoutOwnership(liveOrder, orderId)) {
      showMessageModal('Cierra el cobro activo antes de liberar este pedido.', null, { type: 'warning' });
      return;
    }

    setDraftAction('release');
    try {
      const result = await useActiveOrders.getState().releaseEcommerceDraft(orderId, 'released_from_pos_panel');
      if (result?.success === false) {
        const refreshed = await verifyRemoteState();
        if (
          refreshed?.success === true
          && (
            ['none', 'released'].includes(refreshed.draftStatus)
            || refreshed.claimOwned === false
            || refreshed.claimValid === false
          )
        ) {
          showMessageModal(
            getRemoteClaimLossMessage({
              ...liveOrder,
              ecommerceRemoteDraftStatus: refreshed.draftStatus || null,
              ecommerceRemoteClaimValid: refreshed.claimValid === true,
              ecommerceRemoteClaimExpiresAt: refreshed.claimExpiresAt || null
            }),
            null,
            { type: 'warning' }
          );
          return;
        }
        showMessageModal(result.message || 'No se pudo liberar el pedido. Intenta nuevamente.', null, { type: 'error' });
        return;
      }

      onDraftRemoved?.();
      showMessageModal('Pedido liberado del Punto de Venta. Continúa aceptado en la bandeja.', null, { type: 'success' });
    } finally {
      setDraftAction(null);
    }
  };

  if (!order || order.origin !== 'ecommerce') return null;

  return (
    <section className="ecommerce-conversion-panel" aria-label="Conversión del pedido online">
      <details className="ecommerce-conversion-panel__details">
        <summary>
          <span>Estado del cobro</span>
          <strong>
            {draftExitState.claimLost
              ? getRemoteClaimLossHeading(order)
              : panelHeading}
          </strong>
        </summary>
        <div className="ecommerce-conversion-panel__status-grid">
          <div>
            <span className="ecommerce-conversion-panel__label">Pedido</span>
            <strong>{draftExitState.financialReviewProtected ? 'Revisión protegida' : draftExitState.claimLost ? 'Copia local' : 'Preparado'}</strong>
          </div>
          <div>
            <span className="ecommerce-conversion-panel__label">Inventario</span>
            <strong>{getInventoryCopy(order)}</strong>
          </div>
          <div>
            <span className="ecommerce-conversion-panel__label">Conversión</span>
            <strong>{isStarting ? 'Iniciando cobro…' : STATUS_COPY[conversionStatus] || 'Revisión necesaria'}</strong>
          </div>
          <div>
            <span className="ecommerce-conversion-panel__label">Operación</span>
            <strong>{getOperationalStatusCopy(order)}</strong>
          </div>
        </div>
      </details>

      {blockedMessage && !isConfirmationPending && !draftExitState.claimLost && !draftExitState.financialReviewProtected && (
        <p className="ecommerce-conversion-panel__message" role="status">
          <ShieldAlert size={17} aria-hidden="true" />
          <span>{blockedMessage}</span>
        </p>
      )}

      {draftExitState.claimLost || canCancelExpiredPrepayment ? (
        <div className="ecommerce-conversion-panel__stale" role="alert">
          <p>
            <ShieldAlert size={18} aria-hidden="true" />
            <span>{getRemoteClaimLossMessage(order)}</span>
          </p>
          <div className="ecommerce-conversion-panel__actions">
            {canCancelExpiredPrepayment && (
              <button type="button" className="ecommerce-conversion-panel__button ecommerce-conversion-panel__button--primary"
                onClick={handleCancelExpiredPrepayment} disabled={Boolean(draftAction)}>
                Cancelar intento vencido
              </button>
            )}
            {draftExitState.canProtectReview && (
              <button
                type="button"
                className="ecommerce-conversion-panel__button ecommerce-conversion-panel__button--primary"
                onClick={handleProtectHistoricalReview}
                disabled={Boolean(draftAction)}
              >
                {draftAction === 'protect_review'
                  ? <LoaderCircle className="ecommerce-conversion-panel__spinner" size={18} aria-hidden="true" />
                  : <ShieldAlert size={18} aria-hidden="true" />}
                <span>{draftAction === 'protect_review' ? 'Protegiendo…' : 'Dejar pendiente y continuar vendiendo'}</span>
              </button>
            )}
            <button
              type="button"
              className="ecommerce-conversion-panel__button"
              onClick={() => navigate(`/pedidos-online?order=${order.ecommerceOrderId}`)}
              disabled={Boolean(draftAction)}
            >
              <RefreshCw size={18} aria-hidden="true" />
              <span>Ver pedido en bandeja</span>
            </button>
          </div>
        </div>
      ) : draftExitState.financialReviewProtected ? (
        <div className="ecommerce-conversion-panel__pending" role="status">
          <p>
            <ShieldAlert size={18} aria-hidden="true" />
            <span>{isPendingEcommerceFinancialReviewFence(order)
              ? 'La revisión está apartada mientras se confirma su protección financiera. El bloqueo local durable impide otro cobro de este pedido; puedes continuar en una venta independiente.'
              : order.ecommerceFinancialReviewPersistencePending === true
                ? 'El servidor protegió la revisión, pero la copia local aún no quedó confirmada. El pedido conserva su valla local y sigue apartado.'
                : 'Resultado financiero desconocido. La revisión permanece protegida y apartada; no se liberó ninguna reserva ni se habilitará otro cobro.'}</span>
          </p>
          <div className="ecommerce-conversion-panel__actions">
            {order.ecommerceFinancialReviewPersistencePending === true && (
              <button
                type="button"
                className="ecommerce-conversion-panel__button ecommerce-conversion-panel__button--primary"
                onClick={handleRepairHistoricalReview}
                disabled={Boolean(draftAction)}
              >
                {draftAction === 'persist_review'
                  ? <LoaderCircle className="ecommerce-conversion-panel__spinner" size={18} aria-hidden="true" />
                  : <RefreshCw size={18} aria-hidden="true" />}
                <span>{draftAction === 'persist_review' ? 'Verificando protección…' : isPendingEcommerceFinancialReviewFence(order)
                  ? 'Reintentar protección financiera' : 'Reintentar guardado local'}</span>
              </button>
            )}
            {isParkedEcommerceFinancialReview(order) && <button
              type="button"
              className="ecommerce-conversion-panel__button ecommerce-conversion-panel__button--primary"
              onClick={handleInspectHistoricalReview}
              disabled={Boolean(draftAction)}
            >
              {draftAction === 'inspect_review'
                ? <LoaderCircle className="ecommerce-conversion-panel__spinner" size={18} aria-hidden="true" />
                : <RefreshCw size={18} aria-hidden="true" />}
              <span>{draftAction === 'inspect_review' ? 'Consultando FIN01…' : 'Consultar estado financiero'}</span>
            </button>}
            <button type="button" className="ecommerce-conversion-panel__button" onClick={handleContinueCommercially}>
              Continuar en carrito comercial
            </button>
            {financialInspection && (
              <p className="ecommerce-conversion-panel__message" role="status">
                <ShieldAlert size={17} aria-hidden="true" />
                <span>
                  <strong>{financialInspection.classification || 'indeterminate'}:</strong> {financialInspection.message} La consulta fue de solo lectura; la revisión no se resolvió ni se modificó.
                </span>
              </p>
            )}
          </div>
        </div>
      ) : isConfirmationPending ? (
        <div className="ecommerce-conversion-panel__pending" role="status">
          <p>
            <ReceiptText size={18} aria-hidden="true" />
            <span>La venta fue registrada, pero falta confirmar el pedido online.</span>
          </p>
          <div className="ecommerce-conversion-panel__actions">
            <button
              type="button"
              className="ecommerce-conversion-panel__button ecommerce-conversion-panel__button--primary"
              onClick={handleRetryConfirmation}
              disabled={isRetrying}
            >
              {isRetrying
                ? <LoaderCircle className="ecommerce-conversion-panel__spinner" size={18} aria-hidden="true" />
                : <RefreshCw size={18} aria-hidden="true" />}
              <span>{isRetrying ? 'Confirmando…' : 'Reintentar confirmación'}</span>
            </button>
            <button
              type="button"
              className="ecommerce-conversion-panel__button"
              onClick={() => navigate('/ventas', { state: { saleId: order.ecommerceConvertedSaleId } })}
            >
              <ReceiptText size={18} aria-hidden="true" />
              <span>Ver venta</span>
            </button>
          </div>
        </div>
      ) : conversionStatus === ECOMMERCE_CONVERSION_STATUS.COMPLETED ? (
        <div className="ecommerce-conversion-panel__success" role="status">
          <CheckCircle2 size={18} aria-hidden="true" />
          <span>
            Pedido convertido en venta correctamente.
            {order.ecommerceConvertedSaleFolio && (
              <> Venta vinculada: {order.ecommerceConvertedSaleFolio}.</>
            )}
          </span>
          {order.ecommerceConvertedSaleId && (
            <button
              type="button"
              className="ecommerce-conversion-panel__button"
              onClick={() => navigate('/ventas', { state: { saleId: order.ecommerceConvertedSaleId } })}
            >
              <ReceiptText size={18} aria-hidden="true" />
              <span>Ver venta</span>
            </button>
          )}
        </div>
      ) : canResumePrepayment ? (
        <div className="ecommerce-conversion-panel__actions ecommerce-conversion-panel__actions--checkout">
          <p className="ecommerce-conversion-panel__message" role="status">
            <ShieldAlert size={17} aria-hidden="true" />
            <span>Este intento está antes del despacho. Se conservaron la identidad y los importes; puedes reabrir el mismo cobro o cancelarlo desde el modal.</span>
          </p>
          <button
            type="button"
            className="ecommerce-conversion-panel__checkout"
            onClick={onCheckout}
            disabled={Boolean(draftAction || isCheckingRemote || isRetrying)}
          >
            {isRetrying || isCheckingRemote
              ? <LoaderCircle className="ecommerce-conversion-panel__spinner" size={20} aria-hidden="true" />
              : <CreditCard size={20} aria-hidden="true" />}
            <span>{isRetrying || isCheckingRemote ? 'Verificando…' : 'Reanudar cobro'}</span>
          </button>
        </div>
      ) : requiresFinancialVerification ? (
        <div className="ecommerce-conversion-panel__pending" role="status">
          <p>
            <ShieldAlert size={18} aria-hidden="true" />
            <span>El pedido puede haber llegado al escritor financiero. Se conservará protegido mientras FIN01 verifica su recibo; no se iniciará otra venta.</span>
          </p>
          <div className="ecommerce-conversion-panel__actions">
            <button
              type="button"
              className="ecommerce-conversion-panel__button ecommerce-conversion-panel__button--primary"
              onClick={handleRecoverFinancialAttempt}
              disabled={isRetrying}
            >
              {isRetrying
                ? <LoaderCircle className="ecommerce-conversion-panel__spinner" size={18} aria-hidden="true" />
                : <RefreshCw size={18} aria-hidden="true" />}
              <span>{isRetrying ? 'Verificando FIN01…' : 'Verificar o recuperar FIN01'}</span>
            </button>
            {parkingCandidate && parkingEligibility?.success && parkingEligibility.orderId === orderId
              && parkingEligibility.attemptId === parkingAttempt && (
                <button type="button" className="ecommerce-conversion-panel__button" onClick={handleParkReview} disabled={Boolean(draftAction)}>
                  Dejar pendiente y continuar vendiendo
                </button>
            )}
            {isParkedCloudEcommerceReview(order) && <span>Revisión apartada: el pedido sigue protegido. No repitas el cobro.</span>}
          </div>
        </div>
      ) : ownsCheckoutModal ? (
        <div className="ecommerce-conversion-panel__pending" role="status">
          <p>
            <CreditCard size={18} aria-hidden="true" />
            <span>Este pedido ya tiene un cobro abierto. Continúa en el diálogo actual.</span>
          </p>
        </div>
      ) : (
        <div className="ecommerce-conversion-panel__actions ecommerce-conversion-panel__actions--checkout">
          <button
            type="button"
            className="ecommerce-conversion-panel__checkout"
            onClick={onCheckout}
            disabled={!checkoutEnabled}
          >
            {isBusy || isCheckingRemote
              ? <LoaderCircle className="ecommerce-conversion-panel__spinner" size={20} aria-hidden="true" />
              : <CreditCard size={20} aria-hidden="true" />}
            <span>
              {isStarting
                ? 'Iniciando cobro…'
                : (isBusy
                  ? STATUS_COPY[conversionStatus] || 'Cobro en curso…'
                  : (isCheckingRemote ? 'Verificando…' : 'Cobrar pedido'))}
            </span>
          </button>
          {draftExitState.canRelease && (
            <button
              type="button"
              className="ecommerce-conversion-panel__button ecommerce-conversion-panel__button--danger"
              onClick={handleReleaseDraft}
              disabled={Boolean(draftAction)}
            >
              {draftAction === 'release'
                ? <LoaderCircle className="ecommerce-conversion-panel__spinner" size={18} aria-hidden="true" />
                : <XCircle size={18} aria-hidden="true" />}
              <span>{draftAction === 'release' ? 'Liberando…' : 'Liberar del Punto de Venta'}</span>
            </button>
          )}
        </div>
      )}
    </section>
  );
}

EcommercePosConversionPanel.propTypes = {
  order: PropTypes.object,
  onCheckout: PropTypes.func.isRequired,
  onDraftRemoved: PropTypes.func,
  checkoutModalOwner: PropTypes.shape({
    expectedOrderId: PropTypes.string,
    expectedCheckoutAttemptId: PropTypes.string,
    actorKey: PropTypes.string,
    contextIdentity: PropTypes.string,
    conversionAttemptId: PropTypes.string
  })
};

export const ecommercePosConversionPanelInternals = Object.freeze({
  BUSY_STATUSES,
  CONFIRMATION_STATUSES,
  STATUS_COPY,
  getInventoryCopy,
  getBlockedMessage,
  getDraftExitState,
  getRemoteVerificationScope,
  hasCheckoutModalOwnership,
  isSameOwnedRemoteReservation,
  sameRemoteVerificationScope,
  hasLostRemoteClaim
});
