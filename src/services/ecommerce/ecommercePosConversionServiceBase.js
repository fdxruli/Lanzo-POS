import {
  ECOMMERCE_CLOUD_FINALIZATION_PENDING,
  ECOMMERCE_FINANCIAL_INTENT_IDENTITY_MISMATCH,
  ECOMMERCE_FINANCIAL_INTENT_OWNER_MISMATCH,
  ECOMMERCE_FINANCIAL_RECEIPT_PENDING,
  ECOMMERCE_POS_CONVERSION_FAILED,
  ECOMMERCE_POS_CONVERSION_RESERVATION_LOST,
  ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED,
  ECOMMERCE_PREPAYMENT_RESERVATION_UNVERIFIED
} from './ecommercePosErrorCodes';
import { useActiveOrders } from '../../hooks/pos/useActiveOrders';
import { useAppStore } from '../../store/useAppStore';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import { getActorCheckoutOwnerships, getPendingActorOperations, refreshPersistedActorCheckoutOwnership, runTrackedActorOperationWithHandle } from '../auth/actorOperationalHandoff';
import { registerAdminUpdateBlocker } from '../../pwa/adminUpdateSafety';
import { db, STORES } from '../db/dexie';
import { resolveCommercialTier } from '../license/commercialTier';
import { SALE_STATUS } from '../sales/financialStats';
import { salesCloudCashierService } from '../salesCloud/salesCloudCashierService';
import { supabaseClient } from '../supabase';
import { buildPosSyncAuthContext } from '../sync/posSyncClient';
import {
  checkoutIntentsForOrder,
  classifyCheckoutLease,
  clearedCheckoutAttempt,
  isPendingEcommerceFinancialReviewFence,
  cloudEcommerceFinancialKey,
  isParkedEcommerceFinancialReview
} from '../financial/checkoutAttemptRecovery';
import {
  runFinancialProjectionUnderLease,
  assertFinancialIntentRecoveryAuthority,
  releaseFinancialIntentRecoveryClaim,
  bindPreparedCloudEcommerceFinancialIntent,
  getFinancialIntent,
  inspectCheckoutFinancialReceipt,
  getFinancialIntentReceiptForRecovery
} from '../financial/financialIntentLedger';
import { FINANCIAL_RECEIPT_CLASSIFICATION, classifyFinancialReceipt } from '../financial/financialReceiptClassifier';
import { canonicalJsonV1 } from '../financial/financialCanonicalV1';
import { getEcommercePosContextIdentity, getEcommercePosDeviceIdentity } from './ecommercePosDraftServiceBase';
import {
  getEcommerceActorIdentity,
  hashText,
  updateEcommerceConversionState
} from './ecommercePosConversionState';
import {
  buildEcommerceCheckoutDiagnostic,
  getEcommerceCheckoutAuthority,
  getRemoteOwnershipFailureMessage
} from './ecommercePosOwnershipDiagnostics';
import {
  ECOMMERCE_CONVERSION_STATUS,
  ECOMMERCE_POS_CONVERSION_CONTRACT_VERSION,
  getEcommerceConversionKey
} from './ecommercePosCheckoutConversion';

export const ECOMMERCE_REMOTE_CONTRACT_PENDING = 'ECOMMERCE_REMOTE_CONVERSION_CONTRACT_PENDING';
export const ECOMMERCE_REMOTE_CONFIRMATION_FAILED = 'REMOTE_CONFIRMATION_FAILED';
export const ECOMMERCE_REMOTE_CONFIRMATION_CONFLICT = 'ECOMMERCE_POS_CONVERSION_CONFLICT';
export const ECOMMERCE_REMOTE_RESERVATION_FAILED = 'ECOMMERCE_POS_CONVERSION_RESERVATION_FAILED';
export const ECOMMERCE_REMOTE_RESERVATION_RELEASE_FAILED = 'ECOMMERCE_POS_CONVERSION_CANCEL_FAILED';
export const ECOMMERCE_SALE_READ_FAILED = 'ECOMMERCE_SALE_READ_FAILED';
export const ECOMMERCE_SALE_VERIFICATION_PENDING = 'ECOMMERCE_SALE_VERIFICATION_PENDING';

const SALE_VERIFICATION_PENDING_MESSAGE = 'No se pudo confirmar todavía si la venta fue registrada. El pedido permanece reservado para evitar un cobro duplicado.';
const isAbsent = value => value === null || value === undefined;

const getLicenseKey = (licenseDetails = {}) => (
  licenseDetails.license_key
  || licenseDetails.licenseKey
  || licenseDetails.details?.license_key
  || licenseDetails.details?.licenseKey
  || null
);

const buildAuthArgs = async (licenseDetails = {}) => {
  const licenseKey = getLicenseKey(licenseDetails);
  if (!licenseKey) {
    throw Object.assign(new Error('LICENSE_KEY_REQUIRED'), { code: 'LICENSE_KEY_REQUIRED' });
  }

  const authContext = await buildPosSyncAuthContext({ licenseKey });
  if (!authContext.deviceFingerprint || !authContext.securityToken) {
    throw Object.assign(
      new Error('ECOMMERCE_ORDERS_AUTH_CONTEXT_INCOMPLETE'),
      { code: 'ECOMMERCE_ORDERS_AUTH_CONTEXT_INCOMPLETE' }
    );
  }

  return {
    p_license_key: authContext.licenseKey,
    p_device_fingerprint: authContext.deviceFingerprint,
    p_security_token: authContext.securityToken,
    p_staff_session_token: authContext.staffSessionToken || null
  };
};

const parsePayload = (data) => {
  if (typeof data === 'string') {
    try {
      return JSON.parse(data);
    } catch {
      return { success: false, code: 'INVALID_RPC_RESPONSE' };
    }
  }
  return data && typeof data === 'object'
    ? data
    : { success: false, code: 'INVALID_RPC_RESPONSE' };
};

const isMissingRpcError = (error = {}) => {
  const code = String(error.code || '').toUpperCase();
  const message = String(error.message || '').toLowerCase();
  return (
    code === 'PGRST202'
    || code === '42883'
    || message.includes('could not find the function')
    || message.includes('does not exist')
    || message.includes('schema cache')
  );
};

const missingContractResult = () => ({
  success: false,
  code: ECOMMERCE_REMOTE_CONTRACT_PENDING,
  remoteContractVersion: 0,
  message: 'El contrato remoto de conversión todavía no está disponible.'
});

const callConversionRpc = async (rpcName, args) => {
  if (!supabaseClient) return missingContractResult();

  const { data, error } = await supabaseClient.rpc(rpcName, args);
  if (error) {
    if (isMissingRpcError(error)) return missingContractResult();
    return {
      success: false,
      code: error.code || ECOMMERCE_POS_CONVERSION_FAILED,
      message: 'No se pudo verificar o confirmar la conversión del pedido.'
    };
  }

  const payload = parsePayload(data);
  if (payload.success === false) {
    return {
      success: false,
      code: payload.code || ECOMMERCE_POS_CONVERSION_FAILED,
      message: payload.message || 'No se pudo verificar o confirmar la conversión del pedido.',
      details: payload.details || null,
      remoteContractVersion: Number(payload.contractVersion) || 0
    };
  }
  return payload;
};

export {
  getEcommerceActorIdentity,
  getEcommerceClaimIdentity,
  updateEcommerceConversionState
} from './ecommercePosConversionState';

export async function getEcommercePosConversionRemoteState({
  order,
  licenseDetails = useAppStore.getState().licenseDetails
} = {}) {
  if (!order?.ecommerceOrderId) {
    return {
      success: false,
      code: 'ECOMMERCE_ORDER_ID_REQUIRED',
      remoteContractVersion: 0,
      claimOwned: false,
      claimValid: false
    };
  }

  try {
    const authArgs = await buildAuthArgs(licenseDetails);
    if (order.ecommerceCloudAuthorityGeneration) {
      const handle = actorRuntimeController.capture('pos');
      handle.assertCurrent('pos');
      if (handle.actorKey !== order.ecommerceConversionActorIdentity
        || handle.deviceRef !== order.ecommerceCloudLocalDeviceRef
        || order.ecommerceLicenseIdentity !== getEcommercePosContextIdentity()) return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
      const payload = await callConversionRpc('ecommerce_get_pos_cloud_authority_v1', {
        ...authArgs, p_order_id: order.ecommerceOrderId,
        p_generation: order.ecommerceCloudAuthorityGeneration, p_claim_token: order.ecommerceClaimToken
      });
      handle.assertCurrent('pos');
      if (payload.success !== true) return payload;
      if (payload.generation !== order.ecommerceCloudAuthorityGeneration || payload.orderId !== order.ecommerceOrderId
        || payload.attemptId !== order.ecommerceConversionAttemptId || payload.actorKey !== handle.actorKey
        || payload.deviceRef !== order.ecommerceCloudAuthorityDeviceRef || payload.draftId !== order.id
        || payload.reservedSaleId !== order.id || payload.conversionKey !== getEcommerceConversionKey(order.ecommerceOrderId)
        || (payload.financialKey && payload.financialKey !== cloudEcommerceFinancialKey(order))) {
        return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
      }
      return {
        success: true, remoteContractVersion: Number(payload.contractVersion) || 0,
        orderId: payload.orderId, orderStatus: payload.orderStatus, draftStatus: payload.draftStatus,
        draftId: payload.draftId, conversionStatus: payload.conversionStatus,
        conversionOwned: true, conversionAttemptId: payload.attemptId, reservedSaleId: payload.reservedSaleId,
        conversionStartedAt: payload.conversionStartedAt, convertedSaleId: payload.convertedSaleId,
        convertedAt: payload.convertedAt, conversionKey: payload.conversionKey,
        cloudAuthorityGeneration: payload.generation, cloudAuthorityState: payload.state,
        cloudPreparationAuthorized: payload.preparationEligible === true && payload.state === 'cloud_preparing',
        financialKey: payload.financialKey || null, requestHash: payload.requestHash || null
      };
    }
    const payload = await callConversionRpc('ecommerce_get_pos_conversion_state', {
      ...authArgs,
      p_order_id: order.ecommerceOrderId,
      p_claim_token: order.ecommerceClaimToken || null
    });
    if (payload.success === false) return payload;

    const reviewPayload = await callConversionRpc('ecommerce_get_pos_financial_review_v1', {
      ...authArgs,
      p_order_id: order.ecommerceOrderId
    });
    // This additive read RPC is absent on backends where historical holds are
    // not installed yet. Preserve the legacy checkout contract there; every
    // error from an installed RPC remains fail-closed.
    const historicalReview = reviewPayload.success === true
      && reviewPayload.protected === true
      && reviewPayload.orderId === order.ecommerceOrderId
      && reviewPayload.state === 'review_protected'
      && reviewPayload.financialMode === 'unknown'
      && reviewPayload.dispatchAuthorized === false
      && reviewPayload.terminalResolutionAuthorized === false
      ? {
        generation: reviewPayload.generation,
        state: reviewPayload.state,
        financialMode: reviewPayload.financialMode,
        protectedAt: reviewPayload.protectedAt || null,
        protectedByActorKey: reviewPayload.protectedByActorKey || null,
        protectedByDeviceRef: reviewPayload.protectedByDeviceRef || null,
        originalConversionAttemptId: reviewPayload.originalConversionAttemptId || null,
        originalConversionSaleId: reviewPayload.originalConversionSaleId || null,
        originalConversionKey: reviewPayload.originalConversionKey || null,
        originalDraftId: reviewPayload.originalDraftId || null,
        orderId: reviewPayload.orderId,
        ecommerceOrderId: reviewPayload.orderId,
        dispatchAuthorized: false,
        terminalResolutionAuthorized: false
      }
      : null;
    if (reviewPayload.success === false
      && reviewPayload.code !== ECOMMERCE_REMOTE_CONTRACT_PENDING) return reviewPayload;

    return {
      success: true,
      remoteContractVersion: Number(payload.contractVersion) || 0,
      orderId: payload.orderId || order.ecommerceOrderId,
      orderStatus: payload.orderStatus || null,
      draftStatus: payload.draftStatus || null,
      draftId: payload.draftId || null,
      claimOwned: payload.claimOwned === true,
      claimValid: payload.claimValid === true,
      claimExpiresAt: payload.claimExpiresAt || null,
      conversionStatus: payload.conversionStatus || 'idle',
      conversionOwned: payload.conversionOwned === true,
      conversionAttemptId: payload.conversionAttemptId || null,
      reservedSaleId: payload.reservedSaleId || null,
      conversionStartedAt: payload.conversionStartedAt || null,
      convertedSaleId: payload.convertedSaleId || null,
      convertedAt: payload.convertedAt || null,
      conversionKey: payload.conversionKey || null,
      financialReview: historicalReview
    };
  } catch (error) {
    return {
      success: false,
      code: error?.code || 'ECOMMERCE_POS_CONVERSION_STATE_FAILED',
      message: 'No se pudo verificar el estado remoto del pedido.',
      remoteContractVersion: 0
    };
  }
}

// Protect an incomplete historical order without inventing a conversion,
// financial key, or claim. The server owns actor/device authorization and
// records this as financialMode=unknown; this RPC never dispatches.
export async function protectEcommercePosFinancialReview({
  order,
  claimTokenOverride,
  licenseDetails = useAppStore.getState().licenseDetails
} = {}) {
  if (order?.origin !== 'ecommerce' || !order.ecommerceOrderId
    || order.ecommerceCloudAuthorityGeneration) {
    return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
  }

  try {
    const actorHandle = actorRuntimeController.capture('pos');
    actorHandle.assertCurrent('pos');
    const authorizedDeviceId = getEcommercePosDeviceIdentity(licenseDetails);
    const authArgs = await buildAuthArgs(licenseDetails);
    actorHandle.assertCurrent('pos');
    const payload = await callConversionRpc('ecommerce_protect_pos_financial_review_v1', {
      ...authArgs,
      p_order_id: order.ecommerceOrderId,
      p_claim_token: claimTokenOverride === undefined
        ? order.ecommerceClaimToken || null
        : claimTokenOverride
    });
    actorHandle.assertCurrent('pos');
    if (payload.success !== true) return payload;
    if (payload.orderId !== order.ecommerceOrderId
      || !payload.generation
      || payload.state !== 'review_protected'
      || payload.financialMode !== 'unknown'
      || !authorizedDeviceId
      || payload.protectedByDeviceRef !== authorizedDeviceId
      || payload.protectedByActorKey !== actorHandle.actorKey
      || payload.dispatchAuthorized !== false
      || payload.terminalResolutionAuthorized !== false) {
      return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
    }
    return {
      success: true,
      generation: payload.generation,
      orderId: payload.orderId,
      state: payload.state,
      financialMode: payload.financialMode,
      protectedAt: payload.protectedAt || null,
      protectedByActorKey: payload.protectedByActorKey || null,
      protectedByDeviceRef: payload.protectedByDeviceRef || null,
      originalConversionAttemptId: payload.originalConversionAttemptId || null,
      originalConversionSaleId: payload.originalConversionSaleId || null,
      originalConversionKey: payload.originalConversionKey || null,
      originalDraftId: payload.originalDraftId || null,
      changed: payload.changed === true,
      idempotent: payload.idempotent === true,
      dispatchAuthorized: false,
      terminalResolutionAuthorized: false
    };
  } catch (error) {
    return { success: false, code: error?.code || 'ECOMMERCE_POS_FINANCIAL_REVIEW_UNAVAILABLE' };
  }
}

const validateReservationArgs = ({ order, attemptId, saleId, conversionKey }) => (
  Boolean(
    order?.ecommerceOrderId
    && order?.ecommerceClaimToken
    && order?.id
    && attemptId
    && saleId
    && conversionKey
  )
);

const callReservationRpc = async ({ rpcName, order, attemptId, saleId, conversionKey, extraArgs = {}, licenseDetails }) => {
  if (!validateReservationArgs({ order, attemptId, saleId, conversionKey })) {
    return {
      success: false,
      code: 'ECOMMERCE_POS_CONVERSION_INVALID_ARGUMENT',
      message: 'Faltan datos requeridos para la conversión.'
    };
  }

  try {
    const authArgs = await buildAuthArgs(licenseDetails);
    return await callConversionRpc(rpcName, {
      ...authArgs,
      p_order_id: order.ecommerceOrderId,
      p_claim_token: order.ecommerceClaimToken,
      p_attempt_id: attemptId,
      p_sale_id: saleId,
      p_conversion_key: conversionKey,
      ...extraArgs
    });
  } catch (error) {
    return {
      success: false,
      code: error?.code || ECOMMERCE_POS_CONVERSION_FAILED,
      message: 'No se pudo completar la operación remota de conversión.'
    };
  }
};

export async function beginEcommercePosConversionRemote({
  order,
  attemptId,
  saleId = order?.id,
  conversionKey = getEcommerceConversionKey(order?.ecommerceOrderId),
  licenseDetails = useAppStore.getState().licenseDetails
} = {}) {
  if (order?.ecommerceCloudAuthorityGeneration) return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
  const payload = await callReservationRpc({
    rpcName: 'ecommerce_begin_pos_conversion',
    order,
    attemptId,
    saleId,
    conversionKey,
    extraArgs: { p_draft_id: order?.id },
    licenseDetails
  });
  if (payload.success === false) {
    return {
      ...payload,
      code: payload.code || ECOMMERCE_REMOTE_RESERVATION_FAILED,
      message: payload.message || 'No se pudo reservar el pedido para cobro.'
    };
  }

  return {
    success: true,
    changed: payload.changed === true,
    idempotent: payload.idempotent === true,
    alreadyCompleted: payload.alreadyCompleted === true,
    remoteContractVersion: Number(payload.contractVersion) || ECOMMERCE_POS_CONVERSION_CONTRACT_VERSION,
    orderId: payload.orderId || order.ecommerceOrderId,
    conversionStatus: payload.conversionStatus || 'reserved',
    conversionAttemptId: payload.conversionAttemptId || attemptId,
    reservedSaleId: payload.reservedSaleId || saleId,
    conversionStartedAt: payload.conversionStartedAt || null,
    convertedSaleId: payload.convertedSaleId || null,
    conversionKey: payload.conversionKey || conversionKey
  };
}

export async function cancelEcommercePosConversionRemote({
  order,
  attemptId = order?.ecommerceConversionAttemptId,
  saleId = order?.id,
  conversionKey = order?.ecommerceCheckoutSnapshot?.ecommerceConversionKey
    || getEcommerceConversionKey(order?.ecommerceOrderId),
  reason = 'cancelled_before_sale',
  licenseDetails = useAppStore.getState().licenseDetails
} = {}) {
  if (order?.ecommerceCloudAuthorityGeneration) return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
  const payload = await callReservationRpc({
    rpcName: 'ecommerce_cancel_pos_conversion',
    order,
    attemptId,
    saleId,
    conversionKey,
    extraArgs: { p_reason: reason },
    licenseDetails
  });
  if (payload.success === false) {
    return {
      ...payload,
      code: payload.code || ECOMMERCE_REMOTE_RESERVATION_RELEASE_FAILED,
      message: payload.message || 'No se pudo liberar la reserva remota de conversión.'
    };
  }

  return {
    success: true,
    changed: payload.changed === true,
    idempotent: payload.idempotent === true,
    remoteContractVersion: Number(payload.contractVersion) || ECOMMERCE_POS_CONVERSION_CONTRACT_VERSION,
    orderId: payload.orderId || order.ecommerceOrderId,
    conversionStatus: payload.conversionStatus || 'idle'
  };
}

export async function completeEcommercePosConversionRemote({
  order,
  saleId,
  attemptId = order?.ecommerceConversionAttemptId,
  conversionKey = getEcommerceConversionKey(order?.ecommerceOrderId),
  licenseDetails = useAppStore.getState().licenseDetails
} = {}) {
  if (order?.ecommerceCloudAuthorityGeneration) {
    try {
      const actorHandle = actorRuntimeController.capture('pos');
      const intent = await getEcommerceFinancialIntent(order);
      if (!intent || intent.blocked || intent.status !== 'COMPLETED'
        || intent.responsePayload?.sale?.id !== saleId || saleId !== order.id) {
        return { success: false, code: ECOMMERCE_FINANCIAL_RECEIPT_PENDING };
      }
      const authArgs = await buildAuthArgs(licenseDetails);
      actorHandle.assertCurrent('pos');
      const result = await callConversionRpc('ecommerce_resolve_pos_cloud_sale_v1', {
        ...authArgs, p_order_id: order.ecommerceOrderId, p_claim_token: order.ecommerceClaimToken,
        p_generation: order.ecommerceCloudAuthorityGeneration, p_financial_key: intent.idempotencyKey,
        p_request_hash: intent.requestHash
      });
      actorHandle.assertCurrent('pos');
      if (result.success !== true) return result;
      if (result.generation !== order.ecommerceCloudAuthorityGeneration || result.convertedSaleId !== saleId
        || result.state !== 'cloud_sale_confirmed') return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
      return result;
    } catch (error) {
      return { success: false, code: error?.code || 'ECOMMERCE_REMOTE_CONFIRMATION_FAILED' };
    }
  }
  const hasHistoricalProtection = Boolean(order?.ecommerceFinancialReviewGeneration
    || order?.ecommerceFinancialReview?.generation
    || order?.ecommerceFinancialReviewState === 'review_protected'
    || order?.ecommerceFinancialReview?.state === 'review_protected');
  if (hasHistoricalProtection) {
    return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
  }
  const legacyCheckoutStillOwnsReservation = (
    order?.ecommerceRemoteConversionOwned === true
    && order?.ecommerceRemoteConversionStatus === 'reserved'
  ) || [
    ECOMMERCE_CONVERSION_STATUS.VALIDATING,
    ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
    ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE,
    ECOMMERCE_CONVERSION_STATUS.SALE_CREATED,
    ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING
  ].includes(order?.ecommerceConversionStatus);
  // Legacy ecommerce checkout may have already committed a Cloud sale before
  // its order conversion was finalized. In that case complete only the
  // server-side order reconciliation; never dispatch or project financial
  // effects again. A live checkout reservation remains on the established
  // completion RPC; only a detached historical sale uses positive recovery.
  // Shadow sales keep their established contract.
  if (!legacyCheckoutStillOwnsReservation && order?.ecommerceOrderId && saleId) {
    try {
      const actorHandle = actorRuntimeController.capture('pos');
      const existingSale = await db.table(STORES.SALES).get(saleId);
      actorHandle.assertCurrent('pos');
      if (existingSale?.id === saleId
        && existingSale.ecommerceOrderId === order.ecommerceOrderId
        && (existingSale.salesChannel || existingSale.sales_channel) === 'ecommerce'
        && (existingSale.sourceMode || existingSale.source_mode) === 'cloud_committed') {
        return reconcileEcommercePosFinancialSaleRemote({
          orderId: order.ecommerceOrderId,
          licenseDetails
        });
      }
    } catch (error) {
      return { success: false, code: error?.code || ECOMMERCE_REMOTE_CONFIRMATION_FAILED };
    }
  }
  if (order?.ecommerceSaleExecutionMode === 'local'
    && resolveCommercialTier(licenseDetails) === 'free') {
    const blocked = { success: false, code: 'ECOMMERCE_FREE_LOCAL_CONFIRMATION_UNVERIFIED' };
    try {
      const actor = actorRuntimeController.capture('pos');
      const sale = await db.table(STORES.SALES).get(saleId);
      const proof = sale?.ecommerceLocalConfirmation;
      const binding = sale?.localCommitBinding;
      if (!isValidEcommerceSale(sale, conversionKey) || sale.cancelledAt || sale.postEffectsCompleted !== true
        || sale.ecommerceOrderId !== order.ecommerceOrderId || sale.id !== order.id || !sale.localReceiptId
        || proof?.attemptId !== attemptId || proof?.claimToken !== order.ecommerceClaimToken
        || proof?.licenseIdentity !== getEcommercePosContextIdentity()
        || binding?.actorKey !== actor.actorKey || binding?.deviceRef !== actor.deviceRef
        || binding?.tenant?.opaqueId !== actor.tenant?.opaqueId
        || binding?.tenant?.databaseName !== actor.tenant?.databaseName) return blocked;
      const receipt = await db.table(STORES.TRANSACTION_LOG).get(sale.localReceiptId);
      if (receipt?.status !== 'COMPLETED' || receipt.type !== 'SALE' || receipt.saleId !== saleId) return blocked;
      const auth = await buildAuthArgs(licenseDetails);
      actor.assertCurrent('pos');
      const result = await callConversionRpc('ecommerce_confirm_free_local_sale_v1', {
        ...auth, p_order_id: order.ecommerceOrderId, p_claim_token: proof.claimToken,
        p_draft_id: order.id, p_attempt_id: attemptId, p_sale_id: saleId,
        p_conversion_key: conversionKey, p_local_receipt_id: sale.localReceiptId
      });
      actor.assertCurrent('pos');
      if (result.success !== true) return result;
      return result.convertedSaleId === saleId && result.orderId === order.ecommerceOrderId
        && result.conversionKey === conversionKey && result.conversionStatus === 'completed' ? result : blocked;
    } catch {
      return blocked;
    }
  }

  const payload = await callReservationRpc({
    rpcName: 'ecommerce_complete_pos_conversion',
    order,
    attemptId,
    saleId,
    conversionKey,
    extraArgs: { p_draft_id: order?.id },
    licenseDetails
  });
  if (payload.success === false) {
    return {
      ...payload,
      code: payload.code || ECOMMERCE_REMOTE_CONFIRMATION_FAILED,
      message: payload.message || 'La venta fue registrada, pero falta confirmar el pedido online.'
    };
  }

  return {
    success: true,
    changed: payload.changed === true,
    idempotent: payload.idempotent === true,
    remoteContractVersion: Number(payload.contractVersion) || ECOMMERCE_POS_CONVERSION_CONTRACT_VERSION,
    orderId: payload.orderId || order.ecommerceOrderId,
    orderStatus: payload.orderStatus || 'converted_to_sale',
    conversionStatus: payload.conversionStatus || 'completed',
    convertedSaleId: payload.convertedSaleId || saleId,
    convertedAt: payload.convertedAt || null,
    conversionKey: payload.conversionKey || conversionKey
  };
}

/**
 * Positive reconciliation of the server's already completed FIN01 sale.
 * The request carries no K/H, claim token, generation, or sale payload; the
 * server reads and proves those original identities under its lock order.
 */
export async function reconcileEcommercePosFinancialSaleRemote({
  orderId,
  licenseDetails = useAppStore.getState().licenseDetails
} = {}) {
  if (!orderId) return { success: false, code: 'ECOMMERCE_ORDER_ID_REQUIRED' };
  try {
    const actorHandle = actorRuntimeController.capture('pos');
    const authArgs = await buildAuthArgs(licenseDetails);
    actorHandle.assertCurrent('pos');
    const result = await callConversionRpc('ecommerce_reconcile_pos_financial_sale_v1', {
      ...authArgs,
      p_order_id: orderId
    });
    actorHandle.assertCurrent('pos');
    if (result.success !== true) return result;
    if (result.orderId !== orderId || result.conversionStatus !== 'completed'
      || !result.convertedSaleId || !result.saleFolio) {
      return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
    }
    return {
      success: true,
      changed: result.changed === true,
      idempotent: result.idempotent === true,
      orderId: result.orderId,
      orderStatus: result.orderStatus,
      conversionStatus: result.conversionStatus,
      convertedSaleId: result.convertedSaleId,
      saleFolio: result.saleFolio,
      financialOperationId: result.financialOperationId || null,
      inventoryDisposition: result.inventoryDisposition || null,
      reviewGeneration: result.reviewGeneration || null
    };
  } catch (error) {
    return { success: false, code: error?.code || ECOMMERCE_REMOTE_CONFIRMATION_FAILED };
  }
}

const getSaleConversionKey = (sale = {}) => (
  sale?.metadata?.idempotencyKey
  || sale?.metadata?.ecommerceConversionKey
  || sale?.idempotencyKey
  || null
);

const isValidEcommerceSale = (sale, conversionKey) => (
  Boolean(sale)
  && (sale.status === SALE_STATUS.CLOSED || sale.status === 'closed')
  && getSaleConversionKey(sale) === conversionKey
);

export async function findEcommerceSale({ orderId, conversionKey } = {}) {
  const resolvedKey = conversionKey || getEcommerceConversionKey(orderId);
  if (!resolvedKey) return null;

  const deterministicId = orderId ? `ecom-${String(orderId).trim()}` : null;
  if (deterministicId) {
    const byId = await db.table(STORES.SALES).get(deterministicId);
    if (isValidEcommerceSale(byId, resolvedKey)) return byId;
  }

  return db.table(STORES.SALES)
    .filter((sale) => isValidEcommerceSale(sale, resolvedKey))
    .first();
}

export async function persistEcommerceCheckoutMetadata(orderId, expectedAttemptId = null) {
  const order = useActiveOrders.getState().activeOrders.get(orderId);
  if (!order || order.origin !== 'ecommerce') return false;
  const attemptId = expectedAttemptId || order.ecommerceConversionAttemptId || null;
  const actorIdentity = order.ecommerceConversionActorIdentity || null;
  if (!attemptId || !actorIdentity || actorIdentity !== getEcommerceActorIdentity()) return false;

  const cloud = Boolean(order.ecommerceCloudAuthorityGeneration);
  const handle = cloud ? actorRuntimeController.capture('pos') : null;
  const ecommercePatch = Object.fromEntries(Object.entries(order).filter(([key, value]) => (
    key.startsWith('ecommerce') && value !== undefined
    && (!cloud || !['ecommerceCloudAuthorityState','ecommerceCloudBoundRequestHash'].includes(key))
  )));
  const sales = db.table(STORES.SALES);
  return db.transaction('rw', sales, async () => {
    const durable = await sales.get(orderId);
    if (!durable
      || durable.origin !== 'ecommerce'
      || (!cloud && durable.status === 'closed' && durable.ecommerceConversionStatus === 'completed')
      || durable.ecommerceLicenseIdentity !== order.ecommerceLicenseIdentity
      || durable.ecommerceOrderId !== order.ecommerceOrderId
      || durable.checkoutAttemptId !== order.checkoutAttemptId
      || durable.ecommerceConversionAttemptId !== attemptId
      || durable.ecommerceConversionActorIdentity !== actorIdentity) return false;
    if (cloud) {
      handle.assertCurrent('pos');
      if (durable.ecommerceCloudAuthorityGeneration !== order.ecommerceCloudAuthorityGeneration
        || durable.ecommerceClaimToken !== order.ecommerceClaimToken
        || durable.ecommerceCloudLocalDeviceRef !== handle.deviceRef
        || durable.ecommerceConversionActorIdentity !== handle.actorKey
        || (durable.ecommercePaymentConfirmedAt && durable.ecommercePaymentConfirmedAt !== order.ecommercePaymentConfirmedAt)
        || durable.ecommerceCloudAuthorityState === 'cloud_sale_confirmed') return false;
    }
    await sales.update(orderId, ecommercePatch);
    handle?.assertCurrent('pos');
    return true;
  });
}

export async function getEcommerceFinancialIntent(order = {}) {
  const conversionKey = order.ecommerceCheckoutSnapshot?.ecommerceConversionKey
    || getEcommerceConversionKey(order.ecommerceOrderId);
  const financialKey = cloudEcommerceFinancialKey(order) || conversionKey;
  if (!financialKey) return null;
  const intent = await db.table(STORES.FINANCIAL_INTENTS)
    .where('idempotencyKey')
    .equals(financialKey)
    .first();
  if (!intent) return null;

  const sale = intent.requestPayload?.sale || {};
  const metadata = sale.metadata && typeof sale.metadata === 'object' ? sale.metadata : {};
  if (intent.operationType !== 'sale.cashier'
    && intent.operationType !== 'sale.cashier_inventory'
    && intent.operationType !== 'sale.credit') {
    return { blocked: true, code: 'ECOMMERCE_FINANCIAL_INTENT_TYPE_MISMATCH' };
  }
  if (metadata.ecommerceConversionKey !== conversionKey
    || String(metadata.ecommerceOrderId || sale.ecommerce_order_id || '') !== String(order.ecommerceOrderId || '')
    || String(sale.local_sale_id || sale.id || '') !== String(order.id || '')) {
    return { blocked: true, code: ECOMMERCE_FINANCIAL_INTENT_IDENTITY_MISMATCH };
  }

  try {
    const actor = actorRuntimeController.capture('pos');
    if (intent.originActorKey !== actor.actorKey
      || intent.originTenantOpaqueId !== actor.tenant?.opaqueId
      || intent.originTenantDatabaseName !== actor.tenant?.databaseName
      || (order.ecommerceCloudAuthorityGeneration && (!['sale.cashier_inventory', 'sale.credit'].includes(intent.operationType)
        || actor.deviceRef !== order.ecommerceCloudLocalDeviceRef || intent.originDeviceRef !== actor.deviceRef
        || actor.actorKey !== order.ecommerceConversionActorIdentity
        || order.ecommerceLicenseIdentity !== getEcommercePosContextIdentity()))) {
      return { blocked: true, code: ECOMMERCE_FINANCIAL_INTENT_OWNER_MISMATCH };
    }
  } catch {
    return { blocked: true, code: 'ECOMMERCE_FINANCIAL_INTENT_OWNER_UNAVAILABLE' };
  }

  return intent;
}

// A payment-modal cancellation may terminalize an unbound Cloud preparation.
// It cannot close a bound K/H attempt: those remain governed by receipt and
// explicit recovery contracts, even when the local ledger is unavailable.
export async function closeEcommerceCloudPreparation({
  order,
  licenseDetails = useAppStore.getState().licenseDetails
} = {}) {
  const blocked = { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
  try {
    const handle = actorRuntimeController.capture('pos');
    handle.assertCurrent('pos');
    if (order?.origin !== 'ecommerce'
      || order.ecommerceCloudAuthorityState !== 'cloud_preparing'
      || isAbsent(order.ecommerceCloudAuthorityGeneration)
      || isAbsent(order.ecommerceConversionAttemptId)
      || order.ecommercePaymentConfirmedAt
      || order.checkoutFinancialIntentId || order.checkoutFinancialIdempotencyKey
      || order.ecommerceCloudBoundRequestHash
      || order.id !== `ecom-${order.ecommerceOrderId}`
      || order.ecommerceConversionActorIdentity !== handle.actorKey
      || order.ecommerceCloudLocalDeviceRef !== handle.deviceRef
      || order.ecommerceCloudTenantOpaqueId !== handle.tenant?.opaqueId
      || order.ecommerceCloudTenantDatabaseName !== handle.tenant?.databaseName) return blocked;
    const intent = await getEcommerceFinancialIntent(order);
    handle.assertCurrent('pos');
    if (intent) return blocked;
    const auth = await buildAuthArgs(licenseDetails);
    handle.assertCurrent('pos');
    const payload = await callConversionRpc('ecommerce_close_pos_cloud_preparation_v1', {
      ...auth, p_order_id: order.ecommerceOrderId,
      p_generation: order.ecommerceCloudAuthorityGeneration
    });
    handle.assertCurrent('pos');
    const proof = payload?.terminalResolution;
    if (payload?.success !== true
      || payload.generation !== order.ecommerceCloudAuthorityGeneration
      || payload.attemptId !== order.ecommerceConversionAttemptId
      || payload.state !== 'cloud_closed_before_binding'
      || proof?.kind !== payload.state || proof?.generation !== payload.generation
      || proof?.attemptId !== payload.attemptId
      || !Number.isFinite(Date.parse(proof?.closedAt || ''))
      || !isAbsent(proof?.saleId) || !isAbsent(proof?.financialKey)
      || !isAbsent(proof?.requestHash)) return blocked;
    return { success: true, idempotent: payload.idempotent === true,
      generation: payload.generation, attemptId: payload.attemptId, terminalResolution: proof };
  } catch (error) {
    return { success: false, code: error?.code || ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
  }
}

const pendingLocal = (saleId, code = 'ECOMMERCE_LOCAL_FINALIZATION_PENDING') => ({
  success: false, removed: false, protected: true, saleId, code
});

const removeLegacyPresentation = (orderId, saleId) => {
  const removal = useActiveOrders.getState().removeEcommerceDraftLocal(orderId);
  return removal?.success === true && !useActiveOrders.getState().activeOrders.has(orderId)
    ? { success: true, removed: true, saleId }
    : pendingLocal(saleId);
};

const legacyCompletionPatch = saleId => ({
  ecommerceConversionStatus: 'completed', ecommerceRemoteConversionStatus: 'completed',
  ecommerceConvertedSaleId: saleId, ecommerceConversionError: null,
  ecommerceCheckoutGateStatus: 'blocked', isLockedForCheckout: false
});

const legacyBusy = (orderId, handle, operationId = null) => getPendingActorOperations().some(op =>
  op.tenantOpaqueId === handle.tenant.opaqueId
  && (['sales.processSale', 'activeOrders.lockOrderForCheckout', 'financialIntent.recover'].includes(op.label)
    || (op.label === 'ecommerce.reconcile.finalize' && op.id !== operationId)))
  || getActorCheckoutOwnerships().some(owner => owner.orderId === orderId
    && (owner.actorKey !== handle.actorKey || owner.tenantOpaqueId !== handle.tenant.opaqueId));

async function finishLegacyPresentation(orderId, handle) {
  const result = removeLegacyPresentation(orderId, orderId);
  if (!result.success) return result;
  const owners = await refreshPersistedActorCheckoutOwnership({ tenant: handle.tenant });
  handle.assertCurrent('pos');
  if (owners.some(owner => owner.orderId === orderId) || useActiveOrders.getState().activeOrders.has(orderId)) {
    return pendingLocal(orderId);
  }
  return { ...result, recoveredStatus: 'completed', changed: true };
}

// FIN01 v2 carries the server UUID inside the envelope. Older receipts may
// lack this envelope. The local ledger id is never the server operation id.
const matchesReceiptOperation = (intent, remote) => {
  const operation = intent.responsePayload?.cloudSyncEnvelope?.operation;
  return (!operation?.operation_id || !remote.financialOperationId || operation.operation_id === remote.financialOperationId)
    && (!operation?.request_hash || operation.request_hash === intent.requestHash)
    && (!operation?.operation_type || operation.operation_type === intent.operationType)
    && (!operation?.idempotency_key || operation.idempotency_key === intent.idempotencyKey);
};

const matchesCheckoutEvidence = (row, intent) => {
  const soldAt = intent.requestPayload?.sale?.sold_at || intent.requestPayload?.sale?.timestamp;
  const receiptTime = intent.responsePayload?.sale?.sold_at;
  return (!row.checkoutFinancialIntentId || row.checkoutFinancialIntentId === intent.id)
    && (!row.checkoutFinancialIdempotencyKey || row.checkoutFinancialIdempotencyKey === intent.idempotencyKey)
    && (!row.checkoutSaleTimestamp || !(soldAt || receiptTime)
      || Date.parse(row.checkoutSaleTimestamp) === Date.parse(soldAt || receiptTime))
    && (!receiptTime || !soldAt || Date.parse(receiptTime) === Date.parse(soldAt));
};

// A completed legacy state read hides the conversion attempt. Bind both local
// attempt IDs to the durable checkout and the unique FIN01 receipt instead.
async function finalizeReconciledEcommerceSaleTracked(remote, handle, receiptOnly, operationId) {
  const saleId = remote.convertedSaleId;
  const pending = pendingLocal(saleId);
  const orderId = `ecom-${remote.orderId}`;
  if (!remote.orderId || remote.success !== true || remote.financialReview || remote.reviewGeneration
    || remote.conversionStatus !== 'completed' || saleId !== orderId) return pending;
  const current = () => useActiveOrders.getState().activeOrders.get(orderId);
  const order = current();
  try {
    handle.assertCurrent('pos');
    const key = getEcommerceConversionKey(remote.orderId);
    const sales = db.table(STORES.SALES);
    const intents = db.table(STORES.FINANCIAL_INTENTS);
    if (!order) {
      const evidence = await db.transaction('r', sales, intents, async () =>
        await sales.get(orderId) || await intents.where('idempotencyKey').equals(key).first()
        || (await checkoutIntentsForOrder(intents, orderId)).length);
      handle.assertCurrent('pos');
      if (evidence || current() || getActorCheckoutOwnerships().some(owner => owner.orderId === orderId)
        || legacyBusy(orderId, handle, operationId)) return pending;
      return { success: false, removed: false, code: 'ECOMMERCE_LOCAL_NOT_PRESENT', saleId };
    }
    const matches = row => row?.id === orderId && row.origin === 'ecommerce'
      && row.ecommerceOrderId === remote.orderId && !row.ecommerceCloudAuthorityGeneration
      && !row.ecommerceLocalConfirmationOnly && row.ecommerceSaleExecutionMode !== 'local'
      && !row.ecommerceFinancialReview && !row.ecommerceFinancialReviewGeneration && !row.ecommerceFinancialReviewState
      && !row.checkoutEcommerceReview && !row.ecommerceCloudAuthorityState
      && (!row.checkoutDeviceRef || row.checkoutDeviceRef === handle.deviceRef)
      && (!row.checkoutActorKey || row.checkoutActorKey === handle.actorKey)
      && (!row.checkoutTenantOpaqueId || row.checkoutTenantOpaqueId === handle.tenant.opaqueId)
      && (!row.checkoutTenantDatabaseName || row.checkoutTenantDatabaseName === handle.tenant.databaseName)
      && (!row.ecommerceCheckoutLockAttemptId || row.ecommerceCheckoutLockAttemptId === order.ecommerceConversionAttemptId)
      && (!row.ecommerceRemoteConversionAttemptId || row.ecommerceRemoteConversionAttemptId === order.ecommerceConversionAttemptId)
      && !row.ecommerceFinancialReviewFence && !row.ecommerceFinancialReviewPersistencePending
      && row.ecommerceLicenseIdentity === getEcommercePosContextIdentity()
      && row.ecommerceConversionActorIdentity === handle.actorKey
      && row.ecommerceClaimToken && row.ecommerceClaimToken === order.ecommerceClaimToken
      && row.ecommerceConversionAttemptId && row.ecommerceConversionAttemptId === order.ecommerceConversionAttemptId
      && row.checkoutAttemptId && row.checkoutAttemptId === order.checkoutAttemptId
      && row.checkoutAttemptId === row.ecommerceCanonicalCheckoutAttemptId
      && (!row.ecommerceConvertedSaleId || row.ecommerceConvertedSaleId === saleId)
      && (!row.ecommerceCheckoutSnapshot || row.ecommerceCheckoutSnapshot.ecommerceConversionKey === key);
    const busy = () => legacyBusy(orderId, handle, operationId);
    if (!handle.actorKey || !handle.deviceRef || !handle.tenant?.opaqueId || !handle.tenant.databaseName
      || !order.ecommerceLicenseIdentity || !matches(order) || busy()
      || (remote.conversionAttemptId && remote.conversionAttemptId !== order.ecommerceConversionAttemptId)
      || (remote.conversionKey && remote.conversionKey !== key)
      || (remote.draftId && remote.draftId !== orderId)) return pending;
    let intent = await getEcommerceFinancialIntent(order);
    const validReceipt = (item, newReceipt = false) => item?.id && item.id === intent.id && item.requestHash && item.requestHash === intent.requestHash
      && item.idempotencyKey === key && item.originDeviceRef === handle.deviceRef
      && item.originActorKey === handle.actorKey && item.originTenantOpaqueId === handle.tenant.opaqueId
      && item.originTenantDatabaseName === handle.tenant.databaseName
      && item.status === 'COMPLETED' && item.lastReceiptStatus === 'COMPLETED'
      && item.responsePayload?.success === true && item.responsePayload.idempotency_key === key
      && item.responsePayload.sale?.id === saleId && item.responsePayload.sale.status === 'closed'
      && item.responsePayload.sale.metadata?.ecommerceOrderId === remote.orderId
      && item.responsePayload.sale.folio && (!remote.saleFolio || remote.saleFolio === item.responsePayload.sale.folio)
      && matchesReceiptOperation(item, remote)
      && (newReceipt || item.responsePayload.cloudSyncEnvelope?.operation?.operation_id
        === intent.responsePayload?.cloudSyncEnvelope?.operation?.operation_id)
      && (newReceipt || canonicalJsonV1(item.responsePayload) === canonicalJsonV1(intent.responsePayload))
      && item.requestPayload?.sale?.local_sale_id === saleId
      && item.requestPayload.sale.metadata?.ecommerceConversionKey === key;
    if (!intent || intent.blocked) return pending;
    if (!validReceipt(intent) && receiptOnly) {
      const original = intent;
      const leaseId = globalThis.crypto?.randomUUID?.();
      if (!leaseId) return pending;
      const eligible = item => item?.id === original.id && item.requestHash === original.requestHash
        && item.idempotencyKey === key && ['sale.cashier', 'sale.cashier_inventory', 'sale.credit'].includes(item.operationType)
        && item.originDeviceRef === handle.deviceRef && item.originActorKey === handle.actorKey
        && item.originTenantOpaqueId === handle.tenant.opaqueId && item.originTenantDatabaseName === handle.tenant.databaseName
        && ['DISPATCHING', 'PENDING_RECEIPT'].includes(item.status)
        && Number.isInteger(item.dispatchAttemptCount) && item.dispatchAttemptCount > 0
        && item.firstDispatchAt && item.lastDispatchAt && !item.responsePayload
        && item.lastReceiptStatus !== 'SERVER_ROLLBACK'
        && (!item.lastProtocolCode || item.lastProtocolCode === 'IDEMPOTENCY_PROCESSING')
        && item.requestPayload?.sale?.local_sale_id === saleId
        && item.requestPayload.sale.metadata?.ecommerceConversionKey === key
        && item.requestPayload.sale.metadata?.ecommerceOrderId === remote.orderId;
      const validContext = async () => {
        const row = await sales.get(orderId);
        const related = await checkoutIntentsForOrder(intents, orderId);
        handle.assertCurrent('pos');
        if (!matches(row) || !matches(current()) || busy() || row.checkoutActorKey !== handle.actorKey
          || row.deviceId !== handle.deviceRef || related.length !== 1 || !eligible(related[0])
          || !matchesCheckoutEvidence(row, related[0]) || !matchesCheckoutEvidence(current(), related[0])) return null;
        assertFinancialIntentRecoveryAuthority(related[0], handle);
        return related[0];
      };
      const claimed = await db.transaction('rw', sales, intents, async () => {
        const row = await validContext();
        if (!row || !['ABSENT', 'EXPIRED'].includes(classifyCheckoutLease(row))) return false;
        handle.assertCurrent('pos');
        return (await intents.update(row.id, { recoveryLeaseId: leaseId,
          recoveryLeaseUntil: new Date(Date.now() + 30000).toISOString() })) === 1;
      });
      if (!claimed) return pending;
      try {
        const receipt = await getFinancialIntentReceiptForRecovery({ intent: original,
          licenseKey: getLicenseKey(useAppStore.getState().licenseDetails), actorHandle: handle });
        handle.assertCurrent('pos');
        const operation = receipt?.cloudSyncEnvelope?.operation;
        if (classifyFinancialReceipt(receipt) !== FINANCIAL_RECEIPT_CLASSIFICATION.COMPLETED
          || !operation?.operation_id || operation.operation_type !== original.operationType
          || operation.request_hash !== original.requestHash || operation.idempotency_key !== key
          || (remote.financialOperationId && remote.financialOperationId !== operation.operation_id)
          || !receipt.result) return pending;
        const responsePayload = { ...receipt.result, cloudSyncEnvelope: receipt.cloudSyncEnvelope };
        const candidate = { ...original, status: 'COMPLETED', lastReceiptStatus: 'COMPLETED', responsePayload };
        if (!validReceipt(candidate, true)) return pending;
        const persisted = await db.transaction('rw', sales, intents, async () => {
          const row = await validContext();
          const sale = await sales.get(orderId);
          const completed = row && { ...row, status: 'COMPLETED', lastReceiptStatus: 'COMPLETED', responsePayload };
          if (!row || row.recoveryLeaseId !== leaseId || classifyCheckoutLease(row) !== 'ACTIVE'
            || !validReceipt(completed, true) || !matchesCheckoutEvidence(sale, completed)
            || !matchesCheckoutEvidence(current(), completed)) return false;
          handle.assertCurrent('pos');
          return (await intents.update(row.id, { status: 'COMPLETED', lastReceiptStatus: 'COMPLETED',
            lastProtocolCode: null, responsePayload, completedAt: new Date().toISOString() })) === 1;
        });
        if (!persisted) return pending;
      } finally {
        try { await releaseFinancialIntentRecoveryClaim({ intentId: original.id, leaseId, actorHandle: handle }); }
        catch { /* A replaced lease or stale authority remains protected. */ }
      }
      intent = await getFinancialIntent(original.id);
    }
    if (!validReceipt(intent)) return pending;
    const verify = async apply => db.transaction('rw', sales, intents, async () => {
      const row = await sales.get(orderId);
      const related = await checkoutIntentsForOrder(intents, orderId);
      handle.assertCurrent('pos');
      if (!matches(row) || !matches(current()) || busy() || row.checkoutActorKey !== handle.actorKey
        || row.deviceId !== handle.deviceRef || related.length !== 1 || !validReceipt(related[0])) return false;
      if (!matchesCheckoutEvidence(row, related[0]) || !matchesCheckoutEvidence(current(), related[0])) return false;
      if (apply && (related[0].projectionStatus !== 'APPLIED' || !isValidEcommerceSale(row, key)
        || row.sourceMode !== 'cloud_committed' || row.folio !== intent.responsePayload.sale.folio)) return false;
      const lease = classifyCheckoutLease(related[0]);
      if (!['ABSENT', 'EXPIRED'].includes(lease)) return false;
      if (lease === 'EXPIRED') {
        handle.assertCurrent('pos');
        if (await intents.update(related[0].id, { recoveryLeaseId: null, recoveryLeaseUntil: null }) !== 1) return false;
      }
      if (!apply) return true;
      const changed = await sales.update(orderId, legacyCompletionPatch(saleId));
      handle.assertCurrent('pos');
      return changed === 1;
    });
    if (intent.projectionStatus !== 'APPLIED') {
      if (!(await verify(false))) return pending;
      const projectionPending = pendingLocal(saleId, 'ECOMMERCE_CLOUD_PROJECTION_PENDING');
      try {
        const { applyFinancialProjection } = await import('../financial/financialProjectionRegistry');
        await runFinancialProjectionUnderLease({ intentId: intent.id, actorHandle: handle, strictCheckoutLease: true,
          project: ({ intent: projectedIntent, actorHandle }) => applyFinancialProjection({
            intent: projectedIntent, actorHandle,
            projectionLease: { intentId: projectedIntent.id, requestHash: projectedIntent.requestHash,
              idempotencyKey: projectedIntent.idempotencyKey, operationType: projectedIntent.operationType,
              response: canonicalJsonV1(projectedIntent.responsePayload), leaseId: projectedIntent.recoveryLeaseId,
              orderId, verifyOrder: (sale, financial) => matches(sale) && matches(current()) && !busy()
                && matchesCheckoutEvidence(sale, financial) && matchesCheckoutEvidence(current(), financial) }
          }) });
        if ((await getFinancialIntent(intent.id))?.projectionStatus !== 'APPLIED') return projectionPending;
      } catch { return projectionPending; }
    }
    if (!(await verify(true))) return pending;
    handle.assertCurrent('pos');
    if (!matches(current()) || !matchesCheckoutEvidence(current(), intent) || busy()) return pending;
    return await finishLegacyPresentation(orderId, handle);
  } catch { return pending; }
}

export async function finalizeReconciledEcommerceSale(remote, { receiptOnly = false } = {}) {
  const pending = pendingLocal(remote?.convertedSaleId);
  try {
    const handle = actorRuntimeController.capture('pos');
    return await runTrackedActorOperationWithHandle(handle, 'ecommerce.reconcile.finalize', async ({ id }) => {
      const release = registerAdminUpdateBlocker('Estamos confirmando una operación financiera. Espera antes de actualizar.');
      try { return await finalizeReconciledEcommerceSaleTracked(remote, handle, receiptOnly, id); }
      finally { release(); }
    }, 'pos');
  } catch { return pending; }
}

// Free Local stores its checkout identity in the committed sale and SALE
// log, not in a FIN01 intent. Recheck both inside the metadata transaction.
async function finalizeLocalReceipt(order, restored = false) {
  const { id, ecommerceOrderId, ecommerceConversionAttemptId: attempt } = order;
  const pending = pendingLocal(id);
  const current = () => useActiveOrders.getState().activeOrders.get(id);
  try {
    const handle = actorRuntimeController.capture('pos');
    const matches = active => active?.id === id && active.origin === 'ecommerce'
      && active.ecommerceOrderId === ecommerceOrderId && active.ecommerceConversionAttemptId === attempt
      && active.ecommerceClaimToken === order.ecommerceClaimToken
      && active.checkoutAttemptId === order.checkoutAttemptId
      && active.ecommerceConversionActorIdentity === handle.actorKey
      && active.ecommerceLicenseIdentity === getEcommercePosContextIdentity()
      && !active.ecommerceCloudAuthorityGeneration && !active.ecommerceFinancialReview
      && !active.ecommerceFinancialReviewGeneration && !active.ecommerceFinancialReviewFence
      && !active.ecommerceFinancialReviewPersistencePending;
    const available = () => ((restored && !current()) || matches(current())) && !legacyBusy(id, handle);
    const sales = db.table(STORES.SALES);
    const logs = db.table(STORES.TRANSACTION_LOG);
    const saved = await db.transaction('rw', sales, logs, async () => {
      const row = await sales.get(id);
      const proof = row?.ecommerceLocalConfirmation;
      const binding = row?.localCommitBinding;
      if (!isValidEcommerceSale(row, getEcommerceConversionKey(ecommerceOrderId))
        || row.id !== id || id !== `ecom-${ecommerceOrderId}` || row.ecommerceOrderId !== ecommerceOrderId
        || row.cancelledAt || row.postEffectsCompleted !== true || !row.localReceiptId
        || row.ecommerceFinancialReview || row.ecommerceFinancialReviewGeneration || row.ecommerceFinancialReviewFence
        || row.ecommerceFinancialReviewPersistencePending || row.ecommerceFinancialReviewState || row.checkoutEcommerceReview
        || row.ecommerceCloudAuthorityGeneration || !row.localCheckoutAttemptId
        || row.checkoutAttemptId !== row.localCheckoutAttemptId
        || (order.checkoutAttemptId && row.checkoutAttemptId !== order.checkoutAttemptId)
        || !attempt || proof?.attemptId !== attempt || !proof.claimToken || proof.claimToken !== order.ecommerceClaimToken
        || proof.licenseIdentity !== getEcommercePosContextIdentity()
        || binding?.actorKey !== handle.actorKey || binding.deviceRef !== handle.deviceRef
        || binding.tenant?.opaqueId !== handle.tenant.opaqueId || binding.tenant.databaseName !== handle.tenant.databaseName) return false;
      const log = await logs.get(row.localReceiptId);
      handle.assertCurrent('pos');
      if (log?.status !== 'COMPLETED' || log.type !== 'SALE' || log.saleId !== id || !available()) return false;
      const changed = await sales.update(id, legacyCompletionPatch(id));
      handle.assertCurrent('pos');
      return changed === 1;
    });
    handle.assertCurrent('pos');
    if (!saved || !available()) return pending;
    if (current()) return await finishLegacyPresentation(id, handle);
    const owners = await refreshPersistedActorCheckoutOwnership({ tenant: handle.tenant });
    handle.assertCurrent('pos');
    return current() || owners.some(owner => owner.orderId === id) ? pending : { success: true, removed: false };
  } catch { return pending; }
}

export async function finalizeEcommerceConversionLocally({ orderId, saleId, confirmation } = {}) {
  const order = useActiveOrders.getState().activeOrders.get(orderId);
  if (!order || order.origin !== 'ecommerce') return pendingLocal(saleId);

  if (order.ecommerceCloudAuthorityGeneration) {
    try {
      const handle = actorRuntimeController.capture('pos');
      const remote = await getEcommercePosConversionRemoteState({ order });
      const intent = await getEcommerceFinancialIntent(order);
      handle.assertCurrent('pos');
      if (remote?.success !== true || remote.cloudAuthorityState !== 'cloud_sale_confirmed'
        || remote.convertedSaleId !== saleId || !intent || intent.blocked
        || intent.status !== 'COMPLETED' || intent.projectionStatus !== 'APPLIED'
        || remote.financialKey !== intent.idempotencyKey || remote.requestHash !== intent.requestHash
        || saleId !== order.id
        || order.origin !== 'ecommerce' || order.id !== `ecom-${order.ecommerceOrderId}`
        || order.ecommerceLicenseIdentity !== getEcommercePosContextIdentity()
        || order.ecommerceConversionActorIdentity !== handle.actorKey
        || order.ecommerceCloudLocalDeviceRef !== handle.deviceRef
        || order.ecommerceCloudTenantOpaqueId !== handle.tenant?.opaqueId
        || order.ecommerceCloudTenantDatabaseName !== handle.tenant?.databaseName
        || order.checkoutAttemptId !== order.ecommerceCanonicalCheckoutAttemptId
        || order.checkoutActorKey !== handle.actorKey || order.checkoutDeviceRef !== handle.deviceRef
        || order.checkoutTenantOpaqueId !== handle.tenant?.opaqueId
        || order.checkoutTenantDatabaseName !== handle.tenant?.databaseName) {
        return { success: false, code: ECOMMERCE_CLOUD_FINALIZATION_PENDING, saleId };
      }
      const sales = db.table(STORES.SALES);
      const intents = db.table(STORES.FINANCIAL_INTENTS);
      const saved = await db.transaction('rw', sales, intents, async () => {
        const row = await sales.get(orderId);
        handle.assertCurrent('pos');
        if (row?.status !== 'closed' || row.sourceMode !== 'cloud_committed'
          || row.id !== saleId || saleId !== order.id
          || row.origin !== 'ecommerce' || row.ecommerceOrderId !== order.ecommerceOrderId
          || row.ecommerceLicenseIdentity !== order.ecommerceLicenseIdentity
          || !['cloud_active', 'cloud_sale_confirmed'].includes(row.ecommerceCloudAuthorityState)
          || row.ecommerceCloudAuthorityGeneration !== order.ecommerceCloudAuthorityGeneration
          || row.ecommerceConversionAttemptId !== order.ecommerceConversionAttemptId
          || row.ecommerceClaimToken !== order.ecommerceClaimToken
          || row.ecommerceConversionActorIdentity !== handle.actorKey
          || row.ecommerceCloudLocalDeviceRef !== handle.deviceRef
          || row.ecommerceCloudAuthorityDeviceRef !== order.ecommerceCloudAuthorityDeviceRef
          || row.ecommerceCloudTenantOpaqueId !== handle.tenant?.opaqueId
          || row.ecommerceCloudTenantDatabaseName !== handle.tenant?.databaseName
          || row.checkoutAttemptId !== order.checkoutAttemptId
          || row.checkoutActorKey !== handle.actorKey
          || row.checkoutDeviceRef !== handle.deviceRef
          || row.checkoutTenantOpaqueId !== handle.tenant?.opaqueId
          || row.checkoutTenantDatabaseName !== handle.tenant?.databaseName
          || row.ecommerceCloudBoundRequestHash !== intent.requestHash
          || row.checkoutFinancialIntentId !== intent.id
          || row.checkoutFinancialIdempotencyKey !== intent.idempotencyKey) return false;
        const relatedIntents = await checkoutIntentsForOrder(intents, orderId);
        if (relatedIntents.length !== 1 || relatedIntents[0]?.id !== intent.id
          || relatedIntents[0]?.idempotencyKey !== intent.idempotencyKey
          || relatedIntents[0]?.requestHash !== intent.requestHash) return false;
        await sales.update(orderId, { ecommerceCloudAuthorityState: 'cloud_sale_confirmed',
          ecommerceConversionStatus: 'completed', ecommerceRemoteConversionStatus: 'completed',
          ecommerceConvertedSaleId: saleId, ecommerceConversionError: null, ecommerceCheckoutGateStatus: 'blocked',
          isLockedForCheckout: false });
        handle.assertCurrent('pos');
        return true;
      });
      if (!saved) return { success: false, code: ECOMMERCE_CLOUD_FINALIZATION_PENDING, saleId };
      handle.assertCurrent('pos');
      const current = useActiveOrders.getState().activeOrders.get(orderId);
      if (current?.ecommerceCloudAuthorityGeneration !== order.ecommerceCloudAuthorityGeneration
        || current.ecommerceOrderId !== order.ecommerceOrderId
        || current.ecommerceLicenseIdentity !== order.ecommerceLicenseIdentity
        || current.ecommerceConversionAttemptId !== order.ecommerceConversionAttemptId
        || current.ecommerceConversionActorIdentity !== handle.actorKey
        || current.ecommerceCloudLocalDeviceRef !== handle.deviceRef) return { success: false, code: ECOMMERCE_CLOUD_FINALIZATION_PENDING, saleId };
      const updated = useActiveOrders.getState().updateEcommerceCheckoutState(orderId, {
        ecommerceCloudAuthorityState: 'cloud_sale_confirmed', ecommerceConversionStatus: 'completed',
        ecommerceConvertedSaleId: saleId, ecommerceRemoteConversionStatus: 'completed'
      }, { expectedAttemptId: order.ecommerceConversionAttemptId, expectedActorIdentity: handle.actorKey });
      if (updated?.ecommerceCloudAuthorityState !== 'cloud_sale_confirmed') {
        return { success: false, code: ECOMMERCE_CLOUD_FINALIZATION_PENDING, saleId };
      }
      const removal = useActiveOrders.getState().removeEcommerceDraftLocal(orderId);
      if (removal?.success !== true || useActiveOrders.getState().activeOrders.has(orderId)) {
        return { success: false, code: ECOMMERCE_CLOUD_FINALIZATION_PENDING, saleId };
      }
      const ownerships = await refreshPersistedActorCheckoutOwnership({ tenant: handle.tenant });
      handle.assertCurrent('pos');
      if (ownerships.some(ownership => ownership.orderId === orderId)) {
        return { success: false, code: ECOMMERCE_CLOUD_FINALIZATION_PENDING, saleId };
      }
      return { success: true, removed: true, saleId };
    } catch { return { success: false, code: ECOMMERCE_CLOUD_FINALIZATION_PENDING, saleId }; }
  }
  if (orderId !== saleId || isParkedEcommerceFinancialReview(order) || isPendingEcommerceFinancialReviewFence(order)) return pendingLocal(saleId);
  if (confirmation?.success !== true || confirmation.orderId !== order.ecommerceOrderId
    || confirmation.financialReview || confirmation.reviewGeneration
    || (confirmation.conversionAttemptId && confirmation.conversionAttemptId !== order.ecommerceConversionAttemptId)
    || confirmation.convertedSaleId !== saleId || confirmation.conversionStatus !== 'completed') return pendingLocal(saleId);
  if (order.ecommerceSaleExecutionMode !== 'local' && !order.ecommerceLocalConfirmationOnly) {
    return finalizeReconciledEcommerceSale(confirmation);
  }
  return finalizeLocalReceipt(order);
}

const isSameRemoteReservation = (order, remote) => (
  remote?.conversionStatus === 'reserved'
  && remote?.conversionOwned === true
  && remote?.conversionAttemptId === order?.ecommerceConversionAttemptId
  && remote?.reservedSaleId === order?.id
  && Boolean(order?.ecommerceCheckoutSnapshot?.ecommerceConversionKey)
  && remote?.conversionKey === order.ecommerceCheckoutSnapshot.ecommerceConversionKey
);

const shouldVerifyCloudSale = (order = {}) => {
  const mode = String(order.ecommerceSaleExecutionMode || 'unknown').toLowerCase();
  return mode === 'unknown' || mode.startsWith('cloud');
};

const markSaleVerificationPending = ({ orderId, saleId = null, code = ECOMMERCE_SALE_VERIFICATION_PENDING,
  message = SALE_VERIFICATION_PENDING_MESSAGE, diagnostic = null, remoteConversionStatus = 'reserved' }) => {
  updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.ERROR, {
    ecommerceConvertedSaleId: saleId,
    ecommerceCheckoutGateStatus: 'blocked',
    ecommerceRemoteConversionStatus: remoteConversionStatus,
    ...(diagnostic ? { ecommerceCheckoutDiagnostic: diagnostic } : {}),
    ecommerceConversionError: { code, message }
  });
  return {
    success: false,
    code,
    message,
    recoveredStatus: ECOMMERCE_CONVERSION_STATUS.ERROR,
    saleVerificationPending: true,
    saleId,
    ...(diagnostic ? { diagnostic } : {})
  };
};

const verifySaleForRecovery = async ({ order, remote }) => {
  const conversionKey = order.ecommerceCheckoutSnapshot?.ecommerceConversionKey
    || remote?.conversionKey
    || getEcommerceConversionKey(order.ecommerceOrderId);
  const expectedSaleId = order.ecommerceConvertedSaleId
    || remote?.convertedSaleId
    || remote?.reservedSaleId
    || order.id;

  let localSale;
  try {
    localSale = await findEcommerceSale({
      orderId: order.ecommerceOrderId,
      conversionKey
    });
  } catch (error) {
    return {
      success: false,
      code: ECOMMERCE_SALE_READ_FAILED,
      message: 'No se pudo comprobar si la venta ya fue registrada. La reserva remota se conserva.',
      error
    };
  }

  if (localSale) {
    return {
      success: true,
      exists: true,
      source: 'local',
      saleId: localSale.id,
      sale: localSale,
      conversionKey
    };
  }

  if (!shouldVerifyCloudSale(order)) {
    return { success: true, exists: false, source: 'local', conversionKey, expectedSaleId };
  }

  const cloud = await salesCloudCashierService.verifyCommittedSale({
    localSaleId: expectedSaleId,
    idempotencyKey: conversionKey,
    startedAt: order.ecommerceRemoteConversionStartedAt
      || remote?.conversionStartedAt
      || order.ecommerceConversionStartedAt,
    licenseDetails: useAppStore.getState().licenseDetails
  });
  if (cloud.success === false) {
    return {
      success: false,
      code: ECOMMERCE_SALE_VERIFICATION_PENDING,
      message: cloud.message || SALE_VERIFICATION_PENDING_MESSAGE,
      error: cloud.error || null
    };
  }

  if (cloud.exists) {
    return {
      success: true,
      exists: true,
      source: 'cloud',
      saleId: cloud.saleId,
      cloudSaleId: cloud.cloudSaleId,
      sale: cloud.localSale,
      conversionKey
    };
  }

  return { success: true, exists: false, source: 'cloud', conversionKey, expectedSaleId };
};

const buildFinancialInspectionResult = (outcome, message, details = {}) => ({
  success: outcome !== 'indeterminate',
  outcome,
  protected: true,
  message,
  ...details
});

const hasPrepaymentWithoutIntentEvidence = (order = {}) => (
  order.ecommerceCheckoutLifecycleVersion === 1
  && !order.ecommercePaymentConfirmedAt
  && [ECOMMERCE_CONVERSION_STATUS.VALIDATING, ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING]
    .includes(order.ecommerceConversionStatus)
);

const isExpiredOwnPrepaymentReservation = (order, remote) => Boolean(
  order?.origin === 'ecommerce'
  && hasPrepaymentWithoutIntentEvidence(order)
  && !order.ecommerceCloudAuthorityGeneration
  && !order.ecommerceConvertedSaleId
  && !order.checkoutSaleTimestamp
  && !order.checkoutFinancialIntentId && !order.checkoutFinancialIdempotencyKey
  && !isParkedEcommerceFinancialReview(order) && !isPendingEcommerceFinancialReviewFence(order)
  && remote?.success === true && !remote.financialReview && !remote.convertedSaleId
  && remote.claimOwned === true && remote.claimValid === false
  && remote.draftStatus === 'prepared' && remote.draftId === order.id
  && Date.parse(remote.claimExpiresAt) <= Date.now()
  && isSameRemoteReservation(order, remote)
);

// This explicit action uses the original token and attempt with the normal
// cancellation RPC. Expiry alone cannot release a financial review.
export async function cancelExpiredEcommercePrepayment({ orderId, conversionAttemptId } = {}) {
  const blocked = {
    success: false,
    code: 'ECOMMERCE_EXPIRED_PREPAYMENT_UNVERIFIED',
    message: 'No se pudo acreditar que el intento vencido quedó antes del despacho. El pedido sigue protegido.'
  };
  try {
    const handle = actorRuntimeController.capture('pos');
    const getOrder = () => useActiveOrders.getState().activeOrders.get(orderId);
    const order = getOrder();
    const matches = (row) => row?.origin === 'ecommerce'
      && row.ecommerceOrderId === order.ecommerceOrderId
      && row.ecommerceClaimToken === order.ecommerceClaimToken
      && row.ecommerceConversionAttemptId === conversionAttemptId
      && row.ecommerceConversionActorIdentity === handle.actorKey
      && row.ecommerceLicenseIdentity === order.ecommerceLicenseIdentity
      && row.ecommerceCheckoutSnapshot?.ecommerceConversionKey === order.ecommerceCheckoutSnapshot?.ecommerceConversionKey
      && row.ecommerceLicenseIdentity === getEcommercePosContextIdentity();
    if (!order || !conversionAttemptId || !matches(order)
      || useActiveOrders.getState().currentOrderId !== orderId) return blocked;

    const remote = await getEcommercePosConversionRemoteState({ order });
    if (!isExpiredOwnPrepaymentReservation(order, remote)
      || await getEcommerceFinancialIntent(order)
      || await findEcommerceSale({
        orderId: order.ecommerceOrderId,
        conversionKey: order.ecommerceCheckoutSnapshot.ecommerceConversionKey
      })) return blocked;

    const sales = db.table(STORES.SALES);
    const intents = db.table(STORES.FINANCIAL_INTENTS);
    const released = await db.transaction('rw', sales, intents, async () => {
      handle.assertCurrent('pos');
      const durable = await sales.get(orderId);
      const live = getOrder();
      if (useActiveOrders.getState().currentOrderId !== orderId
        || !matches(durable) || !matches(live)
        || !isExpiredOwnPrepaymentReservation(durable, remote)
        || !isExpiredOwnPrepaymentReservation(live, remote)
        || durable.status !== SALE_STATUS.OPEN
        || durable.checkoutAttemptId !== live.checkoutAttemptId) return false;
      if (durable.isLockedForCheckout !== live.isLockedForCheckout
        || (durable.isLockedForCheckout && !durable.checkoutAttemptId)
        || (await checkoutIntentsForOrder(intents, orderId)).length > 0) return false;

      // Fence the original Local writer in the same transaction as the
      // intent check. Keep the ecommerce identity for the authenticated RPC.
      handle.assertCurrent('pos');
      await sales.update(orderId, {
        ...clearedCheckoutAttempt,
        ecommerceCheckoutGateStatus: 'blocked'
      });
      handle.assertCurrent('pos');
      return true;
    });
    if (!released) return blocked;

    useActiveOrders.setState(state => {
      const live = state.activeOrders.get(orderId);
      if (!matches(live) || live.checkoutAttemptId !== order.checkoutAttemptId) return state;
      const activeOrders = new Map(state.activeOrders);
      activeOrders.set(orderId, { ...live, ...clearedCheckoutAttempt, ecommerceCheckoutGateStatus: 'blocked' });
      return { activeOrders, ...(state.currentOrderId === orderId ? { isCurrentOrderLocked: false } : {}) };
    });
    handle.assertCurrent('pos');
    const cancellation = await cancelEcommercePosConversionRemote({ order, reason: 'expired_prepayment_cancelled' });
    handle.assertCurrent('pos');
    if (cancellation.success !== true || cancellation.conversionStatus !== 'idle') return cancellation;
    if (!matches(getOrder())) return blocked;

    updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.IDLE, {
      ecommerceCheckoutGateStatus: 'blocked',
      ecommerceRemoteConversionStatus: 'idle',
      ecommerceConversionError: null
    });
    await persistEcommerceCheckoutMetadata(orderId, conversionAttemptId);
    const release = await useActiveOrders.getState().releaseEcommerceDraft(orderId, 'expired_prepayment_cancelled');
    return { success: true, draftReleased: release?.success === true };
  } catch {
    return blocked;
  }
}

const verifyUndispatchedEcommerceSale = async ({ order, remote } = {}) => {
  const authority = getEcommerceCheckoutAuthority({ order, remote, phase: 'recovery' });
  const ownershipFailureFields = authority.failureFields;
  if (ownershipFailureFields.length > 0) {
    const diagnostic = buildEcommerceCheckoutDiagnostic({
      phase: 'prepayment_recovery', order, remote, failureFields: ownershipFailureFields,
      classification: authority.classification
    });
    return {
      success: false,
      code: ECOMMERCE_PREPAYMENT_RESERVATION_UNVERIFIED,
      message: `No se pudo acreditar la propiedad remota del checkout sin despacho: ${getRemoteOwnershipFailureMessage(ownershipFailureFields)} Se conserva la protección.`,
      ownershipFailureFields,
      diagnostic
    };
  }
  if (remote.convertedSaleId || remote.conversionStatus === 'completed') {
    return {
      success: false,
      code: ECOMMERCE_SALE_VERIFICATION_PENDING,
      message: 'El pedido aparece convertido aunque el intento sigue antes del despacho FIN01. Se conserva la protección para conciliación.'
    };
  }

  const conversionKey = order.ecommerceCheckoutSnapshot?.ecommerceConversionKey
    || remote.conversionKey
    || getEcommerceConversionKey(order.ecommerceOrderId);
  let localSale;
  try {
    localSale = await findEcommerceSale({ orderId: order.ecommerceOrderId, conversionKey });
  } catch {
    return {
      success: false,
      code: ECOMMERCE_SALE_READ_FAILED,
      message: 'No se pudo leer la venta local para acreditar que el checkout sigue sin despacho. Se conserva la protección.'
    };
  }
  return { success: true, localSale: localSale || null };
};

/**
 * Read-only order-detail verification. It requires the matching local checkout
 * and current POS actor, then reads the remote conversion state, local sale and
 * existing FIN01 receipt. It never prepares stock, changes a claim, creates an
 * idempotency key, or enters the FIN01 dispatch path.
 */
export async function inspectEcommercePosOrderFinancialState({
  order: detailOrder,
  licenseDetails = useAppStore.getState().licenseDetails
} = {}) {
  const ecommerceOrderId = detailOrder?.id || null;
  const draftId = detailOrder?.posDraft?.draftId || null;
  const claimToken = detailOrder?.posDraft?.claimToken || null;
  const activeOrder = draftId ? useActiveOrders.getState().activeOrders.get(draftId) : null;
  const historicalReview = isParkedEcommerceFinancialReview(activeOrder);
  if (!ecommerceOrderId || !draftId || (!claimToken && !historicalReview)) {
    return buildFinancialInspectionResult(
      'indeterminate',
      'No están disponibles las referencias originales de pedido y borrador. Se conserva la protección y no se inicia otra operación.'
    );
  }

  const state = useAppStore.getState();
  const contextIdentity = getEcommercePosContextIdentity(state);
  if (
    !contextIdentity
    || !activeOrder
    || activeOrder.origin !== 'ecommerce'
    || activeOrder.id !== draftId
    || activeOrder.ecommerceOrderId !== ecommerceOrderId
    || (activeOrder.ecommerceClaimToken || null) !== claimToken
    || activeOrder.ecommerceLicenseIdentity !== contextIdentity
  ) {
    return buildFinancialInspectionResult(
      'indeterminate',
      'Esta terminal no conserva el borrador original con el mismo pedido, claim y negocio. La reserva queda protegida; consulta desde el terminal autorizado.'
    );
  }

  let actorHandle;
  try {
    actorHandle = actorRuntimeController.capture('pos');
  } catch {
    return buildFinancialInspectionResult(
      'indeterminate',
      'No hay un actor POS autorizado en esta terminal. El pedido permanece protegido; no se consultó ni modificó otra operación.'
    );
  }
  if (
    activeOrder.ecommerceConversionActorIdentity
    && activeOrder.ecommerceConversionActorIdentity !== actorHandle.actorKey
  ) {
    return buildFinancialInspectionResult(
      'indeterminate',
      'El intento financiero pertenece a otro actor. El pedido permanece protegido para su operador autorizado.'
    );
  }

  const lookupOrder = {
    ...activeOrder,
    id: draftId,
    ecommerceOrderId,
    ecommerceClaimToken: claimToken || null
  };
  const remote = await getEcommercePosConversionRemoteState({ order: lookupOrder, licenseDetails });
  actorHandle.assertCurrent('pos');
  if (remote.success === false) {
    return buildFinancialInspectionResult(
      'indeterminate',
      'No se pudo consultar el estado ecommerce desde la terminal autorizada. El pedido permanece protegido.',
      { diagnostic: buildEcommerceCheckoutDiagnostic({
        phase: 'financial_inspection', order: lookupOrder, remote,
        failureFields: ['remote.success'], classification: 'remote_unavailable'
      }) }
    );
  }

  const localKey = activeOrder.ecommerceCheckoutSnapshot?.ecommerceConversionKey || null;
  if (remote.financialReview?.originalConversionKey && localKey
    && remote.financialReview.originalConversionKey !== localKey) {
    return buildFinancialInspectionResult(
      'indeterminate',
      'La referencia local y la referencia histórica del servidor no coinciden. El pedido permanece protegido y no se consultará otra identidad financiera.',
      { remote: { financialReview: remote.financialReview }, lookupReferenceSource: null }
    );
  }
  if (localKey && remote.conversionKey && localKey !== remote.conversionKey) {
    return buildFinancialInspectionResult(
      'indeterminate',
      'La clave de conversión local y remota no coincide. El pedido permanece protegido para revisión del operador autorizado.',
      { diagnostic: buildEcommerceCheckoutDiagnostic({
        phase: 'financial_inspection', order: activeOrder, remote,
        failureFields: ['conversionKey'], classification: 'conversion_reference_incompatible'
      }) }
    );
  }
  // Protected historical reviews may use only a key already captured in the
  // local checkout or stored by the server. Never synthesize a missing legacy
  // financial identity from the ecommerce order ID.
  const historicalKey = remote.financialReview
    ? remote.financialReview.originalConversionKey || remote.conversionKey || null
    : null;
  const conversionKey = localKey || historicalKey || (!remote.financialReview
    ? remote.conversionKey || getEcommerceConversionKey(ecommerceOrderId)
    : null);
  const lookupReferenceSource = localKey ? 'local_snapshot'
    : historicalKey ? (remote.financialReview?.originalConversionKey ? 'historical_server_reference' : 'remote_state')
      : remote.conversionKey ? 'remote_state' : (!remote.financialReview ? 'deterministic_read_only_candidate' : null);
  if (!conversionKey) {
    return buildFinancialInspectionResult(
      'indeterminate',
      'El servidor no conserva una clave original de conversión para esta revisión histórica. No se generó otra identidad financiera y el pedido permanece protegido.',
      { remote: { financialReview: remote.financialReview || null }, lookupReferenceSource: null }
    );
  }

  const orderWithOriginalKey = {
    ...lookupOrder,
    ecommerceCheckoutSnapshot: {
      ...(activeOrder.ecommerceCheckoutSnapshot || {}),
      ecommerceConversionKey: conversionKey
    }
  };

  let financialIntent;
  try {
    financialIntent = await getEcommerceFinancialIntent(orderWithOriginalKey);
  } catch {
    actorHandle.assertCurrent('pos');
    return buildFinancialInspectionResult(
      'indeterminate',
      'No se pudo verificar la intención FIN01 del actor original. El pedido permanece protegido.'
    );
  }
  actorHandle.assertCurrent('pos');
  if (financialIntent?.blocked) {
    return buildFinancialInspectionResult(
      'indeterminate',
      'La intención FIN01 existe, pero su identidad no coincide con este actor o negocio. El pedido permanece protegido para su operador autorizado.'
    );
  }

  if (!financialIntent && hasPrepaymentWithoutIntentEvidence(activeOrder)) {
    const prepayment = await verifyUndispatchedEcommerceSale({ order: orderWithOriginalKey, remote });
    actorHandle.assertCurrent('pos');
    const remoteEvidence = {
      conversionStatus: remote.conversionStatus || 'unknown',
      conversionAttemptId: remote.conversionAttemptId || null,
      reservedSaleId: remote.reservedSaleId || null,
      convertedSaleId: remote.convertedSaleId || null
    };
    if (!prepayment.success) {
      return buildFinancialInspectionResult(
        'indeterminate',
        prepayment.message || 'No se pudo acreditar prepayment sin despacho; el pedido permanece protegido.',
        { remote: remoteEvidence, ownershipFailureFields: prepayment.ownershipFailureFields,
          diagnostic: prepayment.diagnostic, lookupReferenceSource }
      );
    }
    if (prepayment.localSale) {
      return buildFinancialInspectionResult(
        'indeterminate',
        'Se encontró una venta local para el checkout, pero no una intención FIN01 verificable. El pedido permanece protegido para conciliación.',
        { remote: remoteEvidence, saleId: prepayment.localSale.id || null }
      );
    }
    return buildFinancialInspectionResult(
      'prepayment_without_intent',
      'El checkout original sigue antes de confirmar el pago, no tiene una intención FIN01 ni una venta local, y conserva su claim y reserva. Reanuda el mismo checkout desde Punto de Venta.',
      { remote: remoteEvidence, lookupReferenceSource }
    );
  }

  if (financialIntent?.status === 'PREPARED'
    && Number(financialIntent.dispatchAttemptCount || 0) === 0) {
    const prepared = await verifyUndispatchedEcommerceSale({ order: orderWithOriginalKey, remote });
    actorHandle.assertCurrent('pos');
    const remoteEvidence = {
      conversionStatus: remote.conversionStatus || 'unknown',
      conversionAttemptId: remote.conversionAttemptId || null,
      reservedSaleId: remote.reservedSaleId || null,
      convertedSaleId: remote.convertedSaleId || null
    };
    if (!prepared.success) {
      return buildFinancialInspectionResult(
        'indeterminate',
        prepared.message || 'No se pudo acreditar el estado PREPARED sin despacho; el pedido permanece protegido.',
        { remote: remoteEvidence, intentStatus: financialIntent.status, dispatchAttemptCount: 0,
          ownershipFailureFields: prepared.ownershipFailureFields,
          diagnostic: prepared.diagnostic, lookupReferenceSource }
      );
    }
    if (prepared.localSale) {
      return buildFinancialInspectionResult(
        'indeterminate',
        'Existe una venta local aunque FIN01 conserva la intención como PREPARED sin despacho. El pedido permanece protegido para conciliación.',
        { remote: remoteEvidence, intentStatus: financialIntent.status, dispatchAttemptCount: 0,
          saleId: prepared.localSale.id || null }
      );
    }
    return buildFinancialInspectionResult(
      'prepared_without_dispatch',
      'FIN01 conserva la intención original como PREPARED con cero despachos; no hay venta local y la propiedad ecommerce coincide. No se despachó ni se creó otra intención.',
      { remote: remoteEvidence, intentStatus: financialIntent.status, dispatchAttemptCount: 0, lookupReferenceSource }
    );
  }

  const remoteEvidence = {
    conversionStatus: remote.conversionStatus || 'unknown',
    conversionAttemptId: remote.conversionAttemptId || null,
    reservedSaleId: remote.reservedSaleId || null,
    convertedSaleId: remote.convertedSaleId || null
  };
  const financialAuthority = getEcommerceCheckoutAuthority({ order: orderWithOriginalKey, remote, phase: 'financial' });
  const remoteOwnershipFailureFields = financialAuthority.failureFields;
  if (!financialIntent) {
    let saleVerification;
    try {
      saleVerification = await verifySaleForRecovery({ order: orderWithOriginalKey, remote });
    } catch {
      actorHandle.assertCurrent('pos');
      return buildFinancialInspectionResult(
        'indeterminate',
        'No se pudo consultar la venta vinculada. El pedido permanece protegido.'
      );
    }
    actorHandle.assertCurrent('pos');
    if (saleVerification?.success === false) {
      return buildFinancialInspectionResult(
        'indeterminate',
        saleVerification.message || 'No se pudo verificar la venta. El pedido permanece protegido.'
      );
    }
    if (saleVerification?.exists || remote.convertedSaleId || remote.conversionStatus === 'completed') {
      return buildFinancialInspectionResult(
        'indeterminate',
        'El pedido o la venta aparecen en el estado ecommerce, pero esta terminal no conserva una intención FIN01 verificable. Se mantiene protegido para conciliación.',
        { remote: remoteEvidence, saleId: saleVerification?.saleId || remote.convertedSaleId || null }
      );
    }
    return buildFinancialInspectionResult(
      'indeterminate',
      'No se encontró una intención FIN01 en las referencias locales disponibles, pero el estado no acredita prepayment sin despacho. El pedido permanece protegido.',
      { remote: remoteEvidence, lookupReferenceSource,
        ownershipFailureFields: remoteOwnershipFailureFields,
        diagnostic: buildEcommerceCheckoutDiagnostic({
          phase: 'financial_inspection', order: orderWithOriginalKey, remote,
          failureFields: remoteOwnershipFailureFields, classification: financialAuthority.classification
        }) }
    );
  }

  const dispatchAttemptCount = Number(financialIntent.dispatchAttemptCount || 0);
  if (financialIntent.status === 'COMPLETED') {
    if (dispatchAttemptCount === 0) {
      return buildFinancialInspectionResult(
        'indeterminate',
        'FIN01 informa COMPLETED sin registrar un despacho. El pedido permanece protegido porque no hay evidencia suficiente de recibo.',
        { remote: remoteEvidence, intentStatus: financialIntent.status, dispatchAttemptCount }
      );
    }
  }

  if (dispatchAttemptCount > 0) {
    let receipt;
    try {
      receipt = await getFinancialIntentReceiptForRecovery({
        intent: financialIntent,
        licenseKey: getLicenseKey(licenseDetails),
        actorHandle
      });
    } catch {
      actorHandle.assertCurrent('pos');
      return buildFinancialInspectionResult(
        'indeterminate',
        'FIN01 registra un despacho, pero el recibo no está disponible desde esta terminal. No se enviará otro cobro.',
        { remote: remoteEvidence, intentStatus: financialIntent.status, dispatchAttemptCount }
      );
    }
    actorHandle.assertCurrent('pos');
    const receiptClassification = classifyFinancialReceipt(receipt);
    if (receiptClassification === FINANCIAL_RECEIPT_CLASSIFICATION.COMPLETED) {
      return buildFinancialInspectionResult(
        'receipt_confirmed',
        'FIN01 confirmó el recibo del intento original.',
        {
          remote: remoteEvidence,
          intentStatus: 'COMPLETED',
          dispatchAttemptCount,
          saleId: remote.convertedSaleId || null
        }
      );
    }
    if (receiptClassification === FINANCIAL_RECEIPT_CLASSIFICATION.PROCESSING) {
      return buildFinancialInspectionResult(
        'intent_dispatched',
        'FIN01 confirma que el intento original tiene un despacho en proceso. No se enviará otro cobro; el pedido permanece protegido hasta confirmar el recibo.',
        { remote: remoteEvidence, intentStatus: 'PENDING_RECEIPT', dispatchAttemptCount, receiptStatus: 'PROCESSING' }
      );
    }
    return buildFinancialInspectionResult(
      'indeterminate',
      'FIN01 registra un despacho, pero la consulta del recibo no confirma un resultado final. El pedido permanece protegido y no se iniciará otro cobro.',
      {
        remote: remoteEvidence,
        intentStatus: financialIntent.status,
        dispatchAttemptCount,
        receiptStatus: receipt?.status || 'unavailable'
      }
    );
  }

  return buildFinancialInspectionResult(
    'indeterminate',
    'La intención FIN01 no permite acreditar un estado seguro para reanudar. El pedido permanece protegido para verificación del operador autorizado.',
    { remote: remoteEvidence, intentStatus: financialIntent.status, dispatchAttemptCount }
  );
}

const unlockLocalOrder = async (orderId) => {
  const activeOrders = useActiveOrders.getState();
  if (typeof activeOrders.unlockOrder === 'function') {
    await activeOrders.unlockOrder(orderId);
  }
};

const moveRecoveredSaleToConfirmationPending = ({ orderId, saleId, remote }) => {
  updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING, {
    ecommerceConvertedSaleId: saleId,
    ecommerceRemoteConversionStatus: remote?.conversionStatus || 'reserved',
    ecommerceCheckoutGateStatus: 'blocked',
    ecommerceConversionError: {
      code: ECOMMERCE_REMOTE_CONFIRMATION_FAILED,
      message: 'La venta fue registrada, pero falta confirmar el pedido online.'
    }
  });
  return {
    success: true,
    recoveredStatus: ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING,
    saleId,
    changed: true
  };
};

const releaseVerifiedAttemptWithoutSale = async ({ order, orderId, status, remote }) => {
  if (remote?.convertedSaleId || remote?.conversionStatus === 'completed') {
    return markSaleVerificationPending({ orderId, saleId: remote.convertedSaleId || null });
  }

  if (remote?.conversionStatus === 'reserved' && !isSameRemoteReservation(order, remote)) {
    return markSaleVerificationPending({
      orderId,
      code: ECOMMERCE_POS_CONVERSION_RESERVATION_LOST,
      message: 'La reserva remota pertenece a otro intento. El pedido permanece bloqueado.'
    });
  }

  if (status === ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING
    && order.ecommerceCheckoutLifecycleVersion === 1
    && !order.ecommercePaymentConfirmedAt
    && remote?.conversionStatus === 'reserved'
    && remote.claimOwned === true
    && remote.claimValid === true
    && isSameRemoteReservation(order, remote)) {
    return { success: true, recoveredStatus: status, prepayment: true, changed: false };
  }
  if (status === ECOMMERCE_CONVERSION_STATUS.VALIDATING
    && order.ecommerceCheckoutLifecycleVersion === 1
    && !order.ecommercePaymentConfirmedAt) {
    return { success: true, recoveredStatus: status, prepayment: true, changed: false };
  }
  return markSaleVerificationPending({
    orderId,
    code: remote?.claimValid === false
      ? 'ECOMMERCE_PREPAYMENT_RESERVATION_EXPIRED'
      : ECOMMERCE_SALE_VERIFICATION_PENDING,
    message: remote?.claimValid === false
      ? 'La reserva expiró, pero eso no confirma que el cobro no se haya enviado. El pedido permanece protegido para verificación.'
      : SALE_VERIFICATION_PENDING_MESSAGE
  });
};

export async function restoreLocalEcommerceConfirmation({ ecommerceOrderId, isCurrent = () => true } = {}) {
  const blocked = { success: false, code: 'ECOMMERCE_LOCAL_CONFIRMATION_UNVERIFIED',
    message: 'No se pudo acreditar una venta local de este pedido y de esta terminal.' };
  if (!ecommerceOrderId) return blocked;
  try {
    const handle = actorRuntimeController.capture('pos');
    const id = `ecom-${ecommerceOrderId}`;
    const key = getEcommerceConversionKey(ecommerceOrderId);
    const sale = await db.table(STORES.SALES).get(id);
    const proof = sale?.ecommerceLocalConfirmation;
    const binding = sale?.localCommitBinding;
    const matchesLocal = () => Boolean(isValidEcommerceSale(sale, key)
      && sale.salesChannel === 'ecommerce' && sale.ecommerceOrderId === ecommerceOrderId
      && sale.postEffectsCompleted === true && sale.localCheckoutAttemptId
      && sale.checkoutAttemptId === sale.localCheckoutAttemptId
      && proof?.attemptId && proof.claimToken && proof.paymentConfirmedAt && proof.licenseIdentity
      && proof.licenseIdentity === getEcommercePosContextIdentity()
      && proof.snapshot?.ecommerceOrderId === ecommerceOrderId && proof.snapshot?.ecommerceConversionKey === key
      && binding?.actorKey === handle.actorKey && binding?.deviceRef === handle.deviceRef
      && binding?.tenant?.opaqueId === handle.tenant?.opaqueId
      && binding?.tenant?.databaseName === handle.tenant?.databaseName);
    if (!matchesLocal() || !sale.localReceiptId) return blocked;
    const receipt = await db.table(STORES.TRANSACTION_LOG).get(sale.localReceiptId);
    if (receipt?.status !== 'COMPLETED' || receipt.type !== 'SALE' || receipt.saleId !== id) return blocked;
    const projection = {
      id, origin: 'ecommerce', ecommerceOrderId, ecommerceOrderCode: sale.ecommerceOrderCode,
      items: sale.items, total: sale.total, expectedTotal: proof.snapshot.expectedTotal,
      ecommerceLicenseIdentity: proof.licenseIdentity, ecommerceDraftStatus: 'prepared',
      ecommerceClaimToken: proof.claimToken, ecommerceConversionAttemptId: proof.attemptId,
      ecommerceConversionActorIdentity: handle.actorKey, ecommerceCheckoutSnapshot: proof.snapshot,
      ecommercePaymentConfirmedAt: proof.paymentConfirmedAt, ecommerceSaleExecutionMode: 'local',
      ecommerceConvertedSaleId: id, ecommerceConvertedSaleFolio: sale.folio,
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING,
      ecommerceCheckoutGateStatus: 'blocked', ecommerceLocalConfirmationOnly: true, isLockedForCheckout: false
    };
    const remote = await getEcommercePosConversionRemoteState({ order: projection });
    const currentSale = await db.table(STORES.SALES).get(id);
    handle.assertCurrent('pos');
    if (!isValidEcommerceSale(currentSale, key) || currentSale.cancelledAt
      || currentSale.localReceiptId !== sale.localReceiptId
      || currentSale.ecommerceLocalConfirmation?.attemptId !== proof.attemptId) return blocked;
    if (!isCurrent() || !matchesLocal() || remote.success !== true || remote.financialReview
      || remote.orderId !== ecommerceOrderId || remote.conversionKey !== key || !remote.claimOwned
      || remote.draftId !== id || (remote.conversionAttemptId && remote.conversionAttemptId !== proof.attemptId)
      || !((remote.conversionStatus === 'completed' && remote.convertedSaleId === id)
        || (remote.claimOwned && isSameRemoteReservation(projection, remote)))) return blocked;

    if (remote.conversionStatus === 'completed') {
      const current = useActiveOrders.getState().activeOrders.get(id);
      if (current && (current.ecommerceConversionAttemptId !== proof.attemptId
        || current.ecommerceConvertedSaleId !== id)) return blocked;
      const local = await finalizeLocalReceipt(current || projection, !current);
      if (!local.success) return blocked;
      return { success: true, completed: true };
    }

    let restored = false;
    useActiveOrders.setState(state => {
      const existing = state.activeOrders.get(id);
      if (existing && (isParkedEcommerceFinancialReview(existing)
        || isPendingEcommerceFinancialReviewFence(existing)
        || existing.ecommerceCloudAuthorityGeneration || existing.isLockedForCheckout
        || existing.ecommerceConversionAttemptId !== proof.attemptId)) return state;
      const activeOrders = new Map(state.activeOrders);
      activeOrders.set(id, { ...projection, ecommerceRemoteConversionStatus: remote.conversionStatus });
      restored = true;
      return { activeOrders, currentOrderId: id, isCurrentOrderLocked: false };
    });
    if (!restored) return blocked;
    return { success: true, draftId: id };
  } catch {
    return blocked;
  }
}

export async function retryEcommerceConversionConfirmation({ orderId } = {}) {
  let order = useActiveOrders.getState().activeOrders.get(orderId);
  if (!order || order.origin !== 'ecommerce') {
    return { success: false, code: 'ECOMMERCE_DRAFT_NOT_FOUND' };
  }

  if (order.ecommerceCloudAuthorityGeneration) return recoverCloudEcommerceCheckout({ order });
  const remote = await getEcommercePosConversionRemoteState({ order });
  if (remote.success === false) {
    return markSaleVerificationPending({
      orderId,
      saleId: order.ecommerceConvertedSaleId || null,
      code: remote.code || ECOMMERCE_SALE_VERIFICATION_PENDING,
      message: remote.message || SALE_VERIFICATION_PENDING_MESSAGE,
      remoteConversionStatus: 'unknown',
      diagnostic: buildEcommerceCheckoutDiagnostic({
        phase: 'prepayment_recovery', order, remote,
        failureFields: ['remote.success'], classification: 'remote_unavailable'
      })
    });
  }

  if (remote.conversionStatus === 'completed' && order.ecommerceSaleExecutionMode !== 'local' && !order.ecommerceLocalConfirmationOnly) {
    if (remote.orderId !== order.ecommerceOrderId) return pendingLocal(orderId);
    return finalizeReconciledEcommerceSale(remote);
  }
  const verification = await verifySaleForRecovery({ order, remote });
  if (verification.success === false) {
    return markSaleVerificationPending({
      orderId,
      saleId: order.ecommerceConvertedSaleId || remote.convertedSaleId || null,
      code: verification.code,
      message: verification.message
    });
  }
  if (!verification.exists) {
    return markSaleVerificationPending({
      orderId,
      code: 'ECOMMERCE_SALE_NOT_FOUND',
      message: 'No se encontró una venta cerrada con la clave ecommerce esperada. La reserva se conserva.'
    });
  }

  const saleId = verification.saleId;
  if (remote.conversionStatus === 'completed' && remote.convertedSaleId === saleId) {
    const local = await finalizeEcommerceConversionLocally({ orderId, saleId, confirmation: remote });
    if (!local.success) return local;
    return { success: true, idempotent: true, saleId, recoveredStatus: ECOMMERCE_CONVERSION_STATUS.COMPLETED };
  }

  if (!isSameRemoteReservation(order, remote)) {
    return markSaleVerificationPending({
      orderId,
      saleId,
      code: ECOMMERCE_POS_CONVERSION_RESERVATION_LOST,
      message: 'La venta existe, pero la reserva remota ya no coincide con este intento.'
    });
  }

  if (!order.ecommerceConversionAttemptId && remote.conversionAttemptId) {
    updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING, {
      ecommerceConversionAttemptId: remote.conversionAttemptId,
      ecommerceRemoteConversionStatus: remote.conversionStatus,
      ecommerceConvertedSaleId: saleId
    });
    order = useActiveOrders.getState().activeOrders.get(orderId) || order;
  }

  const result = await completeEcommercePosConversionRemote({
    order,
    saleId,
    conversionKey: verification.conversionKey
  });
  if (result.success === false) {
    updateEcommerceConversionState(orderId, ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING, {
      ecommerceConvertedSaleId: saleId,
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceConversionError: {
        code: result.code || ECOMMERCE_REMOTE_CONFIRMATION_FAILED,
        message: result.message || 'La venta fue registrada, pero falta confirmar el pedido online.'
      }
    });
    return { ...result, saleId };
  }

  const local = await finalizeEcommerceConversionLocally({ orderId, saleId, confirmation: result });
  if (!local.success) return local;
  return { ...result, saleId };
}

export async function recoverEcommercePosConversion({ orderId, allowPreparedFirstDispatch = false, explicitReceiptOnly = false } = {}) {
  const order = useActiveOrders.getState().activeOrders.get(orderId);
  if (!order || order.origin !== 'ecommerce') {
    return { success: false, code: 'ECOMMERCE_DRAFT_NOT_FOUND' };
  }

  if (isParkedEcommerceFinancialReview(order)) {
    return { success: false, protected: true, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
  }

  if (order.ecommerceLocalConfirmationOnly) {
    return { success: true, recoveredStatus: ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING, changed: false };
  }

  if (order.ecommerceCloudAuthorityGeneration) {
    return recoverCloudEcommerceCheckout({ order, allowPreparedFirstDispatch });
  }
  const status = order.ecommerceConversionStatus || ECOMMERCE_CONVERSION_STATUS.IDLE;
  if (status === ECOMMERCE_CONVERSION_STATUS.COMPLETED) {
    const remote = await getEcommercePosConversionRemoteState({ order });
    if (remote.financialReview) {
      try {
        const { restoreProtectedEcommerceFinancialReview } = await import('./ecommerceHistoricalReviewProtection');
        await restoreProtectedEcommerceFinancialReview({ orderId, financialReview: remote.financialReview });
      } catch { /* Keep the authenticated remote hold intact. */ }
      return { success: false, protected: true, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
    }
    if (remote.success === false || remote.orderId !== order.ecommerceOrderId) return pendingLocal(orderId);
    if (order.ecommerceSaleExecutionMode === 'local' && remote.conversionStatus === 'completed'
      && remote.convertedSaleId === orderId) return finalizeEcommerceConversionLocally({ orderId, saleId: orderId, confirmation: remote });
    return finalizeReconciledEcommerceSale(remote, { receiptOnly: explicitReceiptOnly });
  }

  const recoverableStatuses = [
    ECOMMERCE_CONVERSION_STATUS.VALIDATING,
    ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
    ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE,
    ECOMMERCE_CONVERSION_STATUS.SALE_CREATED,
    ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING
  ];
  const hasReservationRecoveryPending = status === ECOMMERCE_CONVERSION_STATUS.ERROR
    && order.ecommerceRemoteConversionStatus === 'reserved'
    && Boolean(order.ecommerceConversionAttemptId);

  if (!recoverableStatuses.includes(status) && !hasReservationRecoveryPending) {
    return { success: true, recoveredStatus: status, changed: false };
  }

  // A historical unknown hold must be detected before FIN01 recovery can
  // resume an old intent or conversion cleanup can release a reservation.
  const remote = await getEcommercePosConversionRemoteState({ order });
  if (remote.success === false) {
    return markSaleVerificationPending({
      orderId,
      saleId: order.ecommerceConvertedSaleId || null,
      code: remote.code || ECOMMERCE_SALE_VERIFICATION_PENDING,
      message: remote.message || SALE_VERIFICATION_PENDING_MESSAGE,
      remoteConversionStatus: 'unknown',
      diagnostic: buildEcommerceCheckoutDiagnostic({
        phase: 'prepayment_recovery', order, remote,
        failureFields: ['remote.success'], classification: 'remote_unavailable'
      })
    });
  }
  if (remote.financialReview) {
    try {
      const { restoreProtectedEcommerceFinancialReview } = await import('./ecommerceHistoricalReviewProtection');
      await restoreProtectedEcommerceFinancialReview({ orderId, financialReview: remote.financialReview });
    } catch { /* Keep the authenticated remote hold intact. */ }
    return { success: false, protected: true, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED };
  }

  if (remote.conversionStatus === 'completed' && order.ecommerceSaleExecutionMode !== 'local' && !order.ecommerceLocalConfirmationOnly) {
    if (remote.orderId !== order.ecommerceOrderId) return pendingLocal(orderId);
    return finalizeReconciledEcommerceSale(remote, { receiptOnly: explicitReceiptOnly });
  }
  const financialIntent = await getEcommerceFinancialIntent(order);
  if (financialIntent?.blocked) {
    return markSaleVerificationPending({
      orderId,
      code: financialIntent.code || ECOMMERCE_FINANCIAL_INTENT_OWNER_MISMATCH,
      message: 'La intención FIN01 pertenece a otro actor o identidad. El pedido permanece protegido para su operador autorizado.'
    });
  }
  if (financialIntent) {
    const preparedWithoutDispatch = financialIntent.status === 'PREPARED'
      && Number(financialIntent.dispatchAttemptCount || 0) === 0;
    if (preparedWithoutDispatch && !allowPreparedFirstDispatch) {
      return {
        success: true,
        recoveredStatus: status,
        financialIntentStatus: financialIntent.status,
        needsExplicitRecovery: true,
        changed: false
      };
    }

    if (['PREPARED', 'DISPATCHING', 'PENDING_RECEIPT', 'COMPLETED', 'BLOCKED', 'CONFLICT'].includes(financialIntent.status)) {
      try {
        const actorHandle = actorRuntimeController.capture('pos');
        const { recoverFinancialIntent } = await import('../financial/financialIntentRecovery');
        const financialRecovery = await recoverFinancialIntent({
          intentId: financialIntent.id,
          licenseKey: getLicenseKey(useAppStore.getState().licenseDetails),
          actorHandle
        });
        actorHandle.assertCurrent('pos');
        const projectedSale = await findEcommerceSale({
          orderId: order.ecommerceOrderId,
          conversionKey: order.ecommerceCheckoutSnapshot?.ecommerceConversionKey
            || getEcommerceConversionKey(order.ecommerceOrderId)
        });
        if (projectedSale) {
          const remote = await getEcommercePosConversionRemoteState({ order });
          return moveRecoveredSaleToConfirmationPending({ orderId, saleId: projectedSale.id, remote });
        }
        return markSaleVerificationPending({
          orderId,
          code: ['BLOCKED', 'CONFLICT'].includes(financialIntent.status)
            ? financialIntent.lastProtocolCode || 'FINANCIAL_INTENT_REVIEW_REQUIRED'
            : ECOMMERCE_FINANCIAL_RECEIPT_PENDING,
          message: financialRecovery?.outcome === 'receipt_processing'
            ? 'FIN01 informa que el cobro sigue en proceso. El pedido permanece protegido; vuelve a verificar el recibo.'
            : 'FIN01 conserva el intento, pero no hay una venta local confirmada. El pedido permanece protegido; no se iniciará otro cobro.'
        });
      } catch (error) {
        return markSaleVerificationPending({
          orderId,
          code: error?.code || 'ECOMMERCE_FINANCIAL_RECOVERY_UNAVAILABLE',
          message: 'No se pudo verificar el intento FIN01. El pedido y su reserva permanecen protegidos.'
        });
      }
    }
  }

  if (!financialIntent && hasPrepaymentWithoutIntentEvidence(order)) {
    if (isExpiredOwnPrepaymentReservation(order, remote)) {
      return { success: false, code: 'ECOMMERCE_PREPAYMENT_CLAIM_EXPIRED', prepayment: true, changed: false };
    }
    const prepayment = await verifyUndispatchedEcommerceSale({ order, remote });
    if (!prepayment.success) {
      return markSaleVerificationPending({
        orderId,
        code: prepayment.code || ECOMMERCE_SALE_VERIFICATION_PENDING,
        message: prepayment.message || SALE_VERIFICATION_PENDING_MESSAGE,
        remoteConversionStatus: remote.conversionStatus || 'unknown',
        diagnostic: prepayment.diagnostic || buildEcommerceCheckoutDiagnostic({
          phase: 'prepayment_recovery', order, remote,
          failureFields: prepayment.ownershipFailureFields || [], classification: 'remote_incomplete'
        })
      });
    }
    if (prepayment.localSale) {
      return moveRecoveredSaleToConfirmationPending({ orderId, saleId: prepayment.localSale.id, remote });
    }
    return { success: true, recoveredStatus: status, prepayment: true, changed: false };
  }

  const verification = await verifySaleForRecovery({ order, remote });
  if (verification.success === false) {
    return markSaleVerificationPending({
      orderId,
      saleId: order.ecommerceConvertedSaleId || remote.convertedSaleId || null,
      code: verification.code,
      message: verification.message
    });
  }

  if (verification.exists) {
    if (remote.conversionStatus === 'completed' && remote.convertedSaleId === verification.saleId) {
      const local = await finalizeEcommerceConversionLocally({ orderId, saleId: verification.saleId, confirmation: remote });
      if (!local.success) return local;
      return {
        success: true,
        recoveredStatus: ECOMMERCE_CONVERSION_STATUS.COMPLETED,
        saleId: verification.saleId,
        changed: true
      };
    }
    return moveRecoveredSaleToConfirmationPending({
      orderId,
      saleId: verification.saleId,
      remote
    });
  }

  if ([
    ECOMMERCE_CONVERSION_STATUS.SALE_CREATED,
    ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING
  ].includes(status)) {
    return markSaleVerificationPending({
      orderId,
      saleId: order.ecommerceConvertedSaleId || remote.convertedSaleId || null
    });
  }

  return releaseVerifiedAttemptWithoutSale({ order, orderId, status, remote });
}

export const ecommercePosConversionServiceInternals = Object.freeze({
  SALE_VERIFICATION_PENDING_MESSAGE,
  buildAuthArgs,
  parsePayload,
  isMissingRpcError,
  missingContractResult,
  callConversionRpc,
  hashText,
  validateReservationArgs,
  callReservationRpc,
  getSaleConversionKey,
  isValidEcommerceSale,
  isSameRemoteReservation,
  shouldVerifyCloudSale,
  markSaleVerificationPending,
  verifySaleForRecovery,
  unlockLocalOrder,
  moveRecoveredSaleToConfirmationPending,
  releaseVerifiedAttemptWithoutSale
});


async function recoverCloudEcommerceCheckout({ order, allowPreparedFirstDispatch = false }) {
  const pending = (code, extra = {}) => ({ success: false, code, saleVerificationPending: true,
    preserveEcommerceReservation: true, ...extra });
  try {
    const handle = actorRuntimeController.capture('pos');
    if (handle.actorKey !== order.ecommerceConversionActorIdentity
      || handle.deviceRef !== order.ecommerceCloudLocalDeviceRef
      || order.ecommerceLicenseIdentity !== getEcommercePosContextIdentity()) return pending(ECOMMERCE_FINANCIAL_INTENT_OWNER_MISMATCH);
    const intent = await getEcommerceFinancialIntent(order);
    handle.assertCurrent('pos');
    if (intent?.blocked) return pending(intent.code);
    const relatedIntents = await checkoutIntentsForOrder(db.table(STORES.FINANCIAL_INTENTS), order.id);
    handle.assertCurrent('pos');
    if (relatedIntents.some(candidate => candidate.id !== intent?.id)
      || (intent && !relatedIntents.some(candidate => candidate.id === intent.id
        && candidate.idempotencyKey === intent.idempotencyKey
        && candidate.requestHash === intent.requestHash))) {
      return pending(ECOMMERCE_FINANCIAL_INTENT_IDENTITY_MISMATCH);
    }
    if (!intent) {
      const remote = await getEcommercePosConversionRemoteState({ order });
      if (!order.ecommercePaymentConfirmedAt && remote.cloudPreparationAuthorized === true) {
        return { success: true, prepayment: true, changed: false };
      }
      return pending(ECOMMERCE_FINANCIAL_RECEIPT_PENDING);
    }
    const licenseKey = getLicenseKey(useAppStore.getState().licenseDetails);
    const preparedWithoutDispatch = intent.status === 'PREPARED'
      && Number(intent.dispatchAttemptCount || 0) === 0;
    let cloudAuthority = null;
    if (preparedWithoutDispatch && allowPreparedFirstDispatch) {
      cloudAuthority = await bindPreparedCloudEcommerceFinancialIntent({
        intentId: intent.id, orderId: order.id, licenseKey, actorHandle: handle
      });
      handle.assertCurrent('pos');
    }
    const inspection = await inspectCheckoutFinancialReceipt({ intentId: intent.id, licenseKey, actorHandle: handle });
    handle.assertCurrent('pos');
    if (inspection.receipt?.status !== 'COMPLETED') {
      if (preparedWithoutDispatch && inspection.receipt?.status === 'NOT_FOUND') {
        if (!allowPreparedFirstDispatch) {
          return {
            success: true, needsExplicitRecovery: true, changed: false,
            financialIntentStatus: intent.status, receiptStatus: 'NOT_FOUND'
          };
        }
        const { recoverFinancialIntent } = await import('../financial/financialIntentRecovery');
        const resumed = await recoverFinancialIntent({
          intentId: intent.id, licenseKey, actorHandle: handle, cloudAuthority
        });
        handle.assertCurrent('pos');
        if (resumed?.outcome !== 'first_dispatch') {
          return pending(ECOMMERCE_FINANCIAL_RECEIPT_PENDING, {
            financialIntentStatus: (await getFinancialIntent(intent.id))?.status || intent.status,
            recoveryOutcome: resumed?.outcome || null
          });
        }
      } else {
        return pending(ECOMMERCE_FINANCIAL_RECEIPT_PENDING, { financialIntentStatus: intent.status });
      }
    }
    const { recoverFinancialIntent } = await import('../financial/financialIntentRecovery');
    if (inspection.receipt?.status === 'COMPLETED') {
      await recoverFinancialIntent({ intentId: intent.id, licenseKey, actorHandle: handle });
    }
    handle.assertCurrent('pos');
    const confirmed = await getFinancialIntent(intent.id);
    if (confirmed?.status !== 'COMPLETED' || confirmed.projectionStatus !== 'APPLIED') return pending('ECOMMERCE_CLOUD_PROJECTION_PENDING');
    const current = useActiveOrders.getState().activeOrders.get(order.id);
    if (current?.ecommerceCloudAuthorityGeneration !== order.ecommerceCloudAuthorityGeneration
      || current.ecommerceConversionAttemptId !== order.ecommerceConversionAttemptId) return pending('ECOMMERCE_CHECKOUT_TARGET_CHANGED');
    const saleId = confirmed.responsePayload?.sale?.id;
    if (saleId !== order.id) return pending(ECOMMERCE_FINANCIAL_INTENT_IDENTITY_MISMATCH);
    const resolved = await completeEcommercePosConversionRemote({ order: current, saleId });
    handle.assertCurrent('pos');
    if (resolved.success !== true) return pending(resolved.code, { saleId, confirmationPending: true });
    const local = await finalizeEcommerceConversionLocally({ orderId: order.id, saleId });
    return local.success === true ? { success: true, saleId, recoveredStatus: 'completed', changed: true } : pending(local.code, { saleId, confirmationPending: true });
  } catch (error) { return pending(error?.code || 'ECOMMERCE_FINANCIAL_RECOVERY_UNAVAILABLE'); }
}
