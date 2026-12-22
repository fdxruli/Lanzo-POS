import {
  ECOMMERCE_ORDERS_STALE_RESPONSE,
  ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED,
  ECOMMERCE_POS_DRAFT_PERMISSION_DENIED,
  ECOMMERCE_POS_DRAFT_PREPARE_FAILED
} from './ecommercePosErrorCodes';
import { useActiveOrders } from '../../hooks/pos/useActiveOrders';
import { useAppStore } from '../../store/useAppStore';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import { getTenantRuntimeReadiness } from '../db/tenantRuntimeRouter';
import { queryPosCatalogProductById } from '../products/productCatalogQueryService';
import {
  countCommercialOrders,
  isCommerciallyParkedCheckout,
  isParkedCloudEcommerceReview
} from '../financial/checkoutAttemptRecovery';
import {
  claimEcommerceOrderPosDraft,
  confirmEcommerceOrderPosDraft,
  getEcommerceOrder,
  getEcommerceCloudAuthority,
  releaseEcommerceOrderPosDraft,
  prepareEcommerceCloudAuthority
} from './ecommerceOrderService';
import {
  ECOMMERCE_POS_CASH_REQUIRED,
  verifyEcommercePosPreparationCash
} from './ecommercePosCashGate';

const PREPARE_FAILED = ECOMMERCE_POS_DRAFT_PREPARE_FAILED;
const PRODUCT_MISSING = 'ECOMMERCE_POS_DRAFT_PRODUCT_MISSING';
const CATALOG_NOT_READY = 'ECOMMERCE_POS_DRAFT_CATALOG_NOT_READY';
const CATALOG_READ_FAILED = 'ECOMMERCE_POS_DRAFT_CATALOG_READ_FAILED';
const REMOTE_CONFLICT = 'ECOMMERCE_POS_DRAFT_REMOTE_CONFLICT';
const preparePromises = new Map();
const releaseRecoveryClaims = new Map();
const pendingCloudAuthorities = new Map();
const isAbsent = value => value === null || value === undefined;

const pendingCloudAuthorityKey = (licenseIdentity, orderId) => `${licenseIdentity}:${orderId}`;

const cloudTerminalStates = new Set(['cloud_closed_before_binding', 'cloud_closed_without_dispatch']);

const isCloudOrderSnapshotForSuccessor = (order, read, draftId) => (
  order?.status === 'accepted'
  && order?.financialStatus?.reviewProtected !== true
  && order?.financialStatus?.financialState !== 'review_protected'
  && order?.posDraft?.status === 'prepared'
  && order?.posDraft?.draftId === draftId
  && order?.posConversion?.status === 'reserved'
  && isAbsent(order?.posConversion?.convertedSaleId)
  && order?.stockReservation?.status === 'reserved'
  && order?.stockReservation?.phase === 'fulfillment'
  && read?.orderStatus === 'accepted'
  && read?.draftStatus === 'prepared'
  && read?.draftId === draftId
  && read?.conversionStatus === 'reserved'
  && read?.reservedSaleId === draftId
  && isAbsent(read?.convertedSaleId)
  && read?.conversionKey === `ecommerce:${order.id}`
);

const matchesCloudSuccessorPredecessor = (order, predecessor, handle) => Boolean(
  order?.origin === 'ecommerce' && predecessor?.generation
  && order.ecommerceCloudAuthorityGeneration === predecessor.generation
  && order.ecommerceConversionAttemptId === predecessor.attemptId
  && order.ecommerceOrderId && order.id === `ecom-${order.ecommerceOrderId}`
  && order.ecommerceConversionActorIdentity === handle?.actorKey
  && order.ecommerceCloudLocalDeviceRef === handle?.deviceRef
  && order.ecommerceCloudTenantOpaqueId === handle?.tenant?.opaqueId
  && order.ecommerceCloudTenantDatabaseName === handle?.tenant?.databaseName
  && !order.ecommercePaymentConfirmedAt && !order.ecommerceConvertedSaleId
  && !isParkedCloudEcommerceReview(order)
  && (order.ecommerceCloudAuthorityState === predecessor.terminalResolution?.kind
    || (predecessor.financialKey
      ? order.ecommerceCloudAuthorityState === 'cloud_active'
      : order.ecommerceCloudAuthorityState === 'cloud_preparing'))
  && (order.ecommerceCloudAuthorityState !== predecessor.terminalResolution?.kind
    || sameCloudTerminalProof(order.ecommerceCloudTerminalResolution, predecessor.terminalResolution))
  && ['cloud_preparing','cloud_active','error','idle'].includes(order.ecommerceConversionStatus)
  && predecessor.terminalResolution?.generation === predecessor.generation
  && predecessor.terminalResolution?.attemptId === predecessor.attemptId
  && ['cloud_closed_before_binding','cloud_closed_without_dispatch'].includes(predecessor.terminalResolution?.kind)
  && Number.isFinite(Date.parse(predecessor.terminalResolution.closedAt || ''))
  && (predecessor.terminalResolution.kind === 'cloud_closed_without_dispatch'
    ? predecessor.financialKey === `ecommerce:${order.ecommerceOrderId}:${predecessor.generation}`
      && predecessor.terminalResolution.financialKey === predecessor.financialKey
      && predecessor.terminalResolution.requestHash === predecessor.requestHash
      && predecessor.terminalResolution.saleId === order.id
      && /^sha256:[0-9a-f]{64}$/.test(predecessor.requestHash || '')
      && /^[0-9a-f]{64}$/.test(predecessor.requestDigest || '')
      && order.checkoutFinancialIdempotencyKey === predecessor.financialKey
      && order.ecommerceCloudBoundRequestHash === predecessor.requestHash
    : isAbsent(predecessor.financialKey) && isAbsent(predecessor.requestHash) && isAbsent(predecessor.requestDigest)
      && !order.checkoutFinancialIntentId && !order.checkoutFinancialIdempotencyKey
      && !order.checkoutAttemptId && order.isLockedForCheckout !== true)
);

const stableHash = (value) => {
  const text = String(value || '');
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    h1 = h2 ^ Math.imul(h1 ^ code, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ code, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ code, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ code, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  return [h1, h2, h3, h4].map((part) => (part >>> 0).toString(36).padStart(7, '0')).join('');
};

const getLicenseKey = (licenseDetails = {}) => {
  const details = licenseDetails || {};
  return (
    details.license_key ||
    details.licenseKey ||
    details.details?.license_key ||
    details.details?.licenseKey ||
    ''
  );
};

const getStaffId = (state = {}) => {
  const staff = state.currentStaffUser || {};
  return staff.id || staff.staff_user_id || staff.user_id || staff.username || 'none';
};

export const canPrepareEcommercePosDraft = (state = useAppStore.getState()) => {
  if (state.currentDeviceRole === 'admin') return true;
  if (state.currentDeviceRole !== 'staff') return false;
  return state.currentStaffUser?.permissions?.ecommerce === true
    && state.currentStaffUser?.permissions?.pos === true;
};

export const getEcommercePosContextIdentity = (state = useAppStore.getState()) => {
  const licenseKey = getLicenseKey(state.licenseDetails);
  if (!licenseKey || !canPrepareEcommercePosDraft(state)) return null;

  const actor = [
    state.currentDeviceRole,
    getStaffId(state),
    state.currentStaffUser?.permissions?.ecommerce === true ? 'e1' : 'e0',
    state.currentStaffUser?.permissions?.pos === true ? 'p1' : 'p0'
  ].join(':');
  return `ecomctx-${stableHash(`${licenseKey}:${actor}`)}`;
};

export const getEcommercePosDeviceIdentity = (licenseDetails = useAppStore.getState().licenseDetails) => {
  const deviceId = licenseDetails?.device_id
    || licenseDetails?.deviceId
    || licenseDetails?.details?.device_id
    || licenseDetails?.details?.deviceId;
  return typeof deviceId === 'string' && deviceId.trim() ? deviceId.trim() : null;
};

export const getEcommercePosDraftId = (orderId) => `ecom-${String(orderId || '').trim()}`;

const isDeletedOrInactive = (product = {}) => (
  product.isActive === false ||
  product.is_active === false ||
  Boolean(product.deletedAt || product.deleted_at || product.deletedTimestamp) ||
  ['inactive', 'deleted', 'archived'].includes(String(product.status || '').toLowerCase())
);

const needsInventoryResolution = (product = {}) => Boolean(
  product.batchManagement?.enabled ||
  product.batch_management?.enabled ||
  product.expirationMode === 'batch' ||
  product.expiration_mode === 'batch'
);

const sameCloudTerminalProof = (local, remote) => (
  local?.kind === remote?.kind
  && local?.generation === remote?.generation
  && local?.attemptId === remote?.attemptId
  && local?.closedAt === remote?.closedAt
  && local?.financialKey === remote?.financialKey
  && local?.requestHash === remote?.requestHash
  && local?.saleId === remote?.saleId
);

export const mapEcommerceOrderToPosDraft = ({ order, products, licenseIdentity, claimToken }) => {
  const productMap = new Map((Array.isArray(products) ? products : []).map((product) => [String(product?.id || ''), product]));
  const missingProducts = [];
  const lines = [];

  for (const item of order?.items || []) {
    const sourceProductId = String(item?.sourceProductId || '').trim();
    const product = sourceProductId ? productMap.get(sourceProductId) : null;
    if (!sourceProductId || !product || isDeletedOrInactive(product)) {
      missingProducts.push({
        orderItemId: item?.id || null,
        sourceProductId: sourceProductId || null,
        productName: item?.productName || 'Producto'
      });
      continue;
    }

    const currentPosPrice = Number(product.price) || 0;
    const snapshotPrice = Number(item.unitPrice) || 0;
    lines.push({
      ...product,
      lineId: `ecom-${order.id}-${item.id}`,
      uniqueLineId: `ecom-${order.id}-${item.id}`,
      quantity: Number(item.quantity) || 0,
      price: snapshotPrice,
      currentPosPrice,
      ecommerceOrderItemId: item.id,
      ecommerceSnapshotName: item.productName,
      ecommerceSnapshotPrice: snapshotPrice,
      ecommerceOptions: item.options || {},
      priceSource: 'ecommerce_snapshot',
      origin: 'ecommerce',
      needsInventoryResolution: needsInventoryResolution(product),
      batchId: undefined
    });
  }

  if (missingProducts.length > 0 || lines.length !== (order?.items || []).length) {
    return { success: false, code: PRODUCT_MISSING, missingProducts };
  }

  const draftId = getEcommercePosDraftId(order.id);
  return {
    success: true,
    draft: {
      id: draftId,
      items: lines,
      origin: 'ecommerce',
      ecommerceOrderId: order.id,
      ecommerceOrderCode: order.code,
      ecommerceLicenseIdentity: licenseIdentity,
      ecommerceDraftStatus: order.posDraft?.status === 'prepared' ? 'prepared' : 'claimed',
      ecommerceClaimToken: claimToken,
      ecommerceOperationalStatus: order.fulfillment?.internalStatus || order.fulfillment?.status || 'accepted',
      fulfillmentMethod: order.fulfillmentMethod,
      expectedSubtotal: order.totals?.subtotal,
      expectedDeliveryFee: order.totals?.deliveryFee,
      expectedDiscountTotal: order.totals?.discountTotal,
      expectedTaxTotal: order.totals?.taxTotal,
      expectedTotal: order.totals?.total,
      currency: order.totals?.currency || 'MXN'
    }
  };
};

const createRequestKey = (orderId) => {
  const randomPart = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `ecom-pos-1:${orderId}:${randomPart}`;
};

const staleResult = () => ({
  success: false,
  stale: true,
  refreshRequired: true,
  code: ECOMMERCE_ORDERS_STALE_RESPONSE,
  message: 'La sesión cambió antes de completar la preparación.'
});

const sameCatalogRuntime = (left, right) => {
  if (!left?.ready || !right?.ready) return false;
  if (!left.runtime || !right.runtime) return left.runtime === right.runtime;
  return left.runtime.opaqueId === right.runtime.opaqueId
    && left.runtime.databaseName === right.runtime.databaseName
    && left.runtime.generation === right.runtime.generation;
};

const conflictResult = (message = 'El estado del borrador cambió. Recarga el pedido antes de continuar.') => ({
  success: false,
  refreshRequired: true,
  code: REMOTE_CONFLICT,
  message
});

const releaseClaimSafely = async ({ licenseDetails, orderId, claimToken, reason }) => (
  releaseEcommerceOrderPosDraft({ licenseDetails, orderId, claimToken, reason })
);

const removeLocalDraft = (draftId) => {
  const local = useActiveOrders.getState().activeOrders.get(draftId);
  if (local?.origin === 'ecommerce') {
    useActiveOrders.getState().removeEcommerceDraftLocal(draftId);
  }
};

const rememberReleaseRecovery = ({ orderId, draftId, claimToken, licenseIdentity }) => {
  if (!orderId || !claimToken) return;
  releaseRecoveryClaims.set(orderId, { orderId, draftId, claimToken, licenseIdentity });

  const local = draftId ? useActiveOrders.getState().activeOrders.get(draftId) : null;
  if (local?.origin === 'ecommerce') {
    useActiveOrders.getState().updateOrder(draftId, {
      ecommerceDraftStatus: 'error_releasing',
      ecommerceClaimToken: claimToken,
      ecommerceReleaseRecoveryRequired: true
    });
  }
};

const cleanupClaimAfterFailure = async ({
  licenseDetails,
  orderId,
  draftId,
  claimToken,
  licenseIdentity,
  reason
}) => {
  const releaseResult = await releaseClaimSafely({ licenseDetails, orderId, claimToken, reason });
  if (releaseResult.success !== false) {
    releaseRecoveryClaims.delete(orderId);
    removeLocalDraft(draftId);
    return { released: true, releaseResult };
  }

  rememberReleaseRecovery({ orderId, draftId, claimToken, licenseIdentity });
  return { released: false, releaseResult };
};

const localMatchesPreparedRemote = ({ local, remoteOrder, draftId, licenseIdentity }) => (
  local?.origin === 'ecommerce'
  && remoteOrder?.status === 'accepted'
  && remoteOrder?.posDraft?.status === 'prepared'
  && remoteOrder?.posDraft?.isClaimedByCurrentActor === true
  && Boolean(remoteOrder?.posDraft?.claimToken)
  && remoteOrder.posDraft.draftId === draftId
  && local.id === draftId
  && local.ecommerceOrderId === remoteOrder.id
  && local.ecommerceLicenseIdentity === licenseIdentity
  && local.ecommerceClaimToken === remoteOrder.posDraft.claimToken
  && local.ecommerceDraftStatus === 'prepared'
);

export async function retryReleaseEcommerceDraft({ orderId, draftId } = {}) {
  const state = useAppStore.getState();
  const licenseIdentity = getEcommercePosContextIdentity(state);
  if (!licenseIdentity) {
    return { success: false, code: ECOMMERCE_POS_DRAFT_PERMISSION_DENIED };
  }

  const resolvedDraftId = draftId || getEcommercePosDraftId(orderId);
  const local = useActiveOrders.getState().activeOrders.get(resolvedDraftId);
  const recovery = releaseRecoveryClaims.get(orderId) || (
    local?.origin === 'ecommerce'
      ? {
          orderId: local.ecommerceOrderId,
          draftId: resolvedDraftId,
          claimToken: local.ecommerceClaimToken,
          licenseIdentity: local.ecommerceLicenseIdentity
        }
      : null
  );

  if (!recovery?.orderId || !recovery?.claimToken || recovery.licenseIdentity !== licenseIdentity) {
    return conflictResult('No existe una reserva local válida para reintentar la liberación.');
  }

  if (local?.ecommerceCloudAuthorityGeneration) return conflictResult('La autoridad Cloud requiere su cierre explícito.');

  const result = await releaseClaimSafely({
    licenseDetails: state.licenseDetails,
    orderId: recovery.orderId,
    claimToken: recovery.claimToken,
    reason: 'retry_release'
  });

  if (result.success === false) {
    rememberReleaseRecovery(recovery);
    return result;
  }

  releaseRecoveryClaims.delete(recovery.orderId);
  removeLocalDraft(recovery.draftId);
  return result;
}

async function runPrepareEcommerceOrderPosDraft({ order, expectedCashContext = null, isRequestCurrent = null } = {}) {
  if (!order?.id) {
    return { success: false, code: PREPARE_FAILED, message: 'No se encontró el pedido.' };
  }

  const startState = useAppStore.getState();
  const licenseIdentity = getEcommercePosContextIdentity(startState);
  if (!licenseIdentity) {
    return { success: false, code: ECOMMERCE_POS_DRAFT_PERMISSION_DENIED };
  }

  const isContextCurrent = () => getEcommercePosContextIdentity(useAppStore.getState()) === licenseIdentity;
  const isPreparationCurrent = () => {
    if (!isContextCurrent()) return false;
    if (typeof isRequestCurrent !== 'function') return true;
    try {
      return isRequestCurrent() === true;
    } catch {
      return false;
    }
  };
  const licenseDetails = startState.licenseDetails;
  const draftId = getEcommercePosDraftId(order.id);
  if (!isPreparationCurrent()) return staleResult();

  const detailResult = await getEcommerceOrder({ licenseDetails, orderId: order.id });
  if (detailResult.success === false) return detailResult;
  if (!isPreparationCurrent()) return staleResult();

  let remoteOrder = detailResult.order;
  let activeOrders = useActiveOrders.getState();
  let existing = activeOrders.activeOrders.get(draftId);
  const cloudRequired = remoteOrder?.cloudPreparationRequired === true;

  if (isCommerciallyParkedCheckout(existing)) {
    return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED, message: 'Este pedido permanece protegido para revisión.' };
  }

  if (remoteOrder?.status !== 'accepted') {
    if (!existing?.ecommerceCloudAuthorityGeneration) removeLocalDraft(draftId);
    return {
      success: false,
      refreshRequired: true,
      code: 'ECOMMERCE_ORDER_INVALID_TRANSITION',
      message: 'Solo los pedidos aceptados pueden prepararse.'
    };
  }

  const initialRemoteStatus = remoteOrder?.posDraft?.status || 'none';
  const initialRemoteOwner = remoteOrder?.posDraft?.isClaimedByCurrentActor === true;
  const initialRemoteToken = remoteOrder?.posDraft?.claimToken || null;
  // An earlier remote generation is not a legacy draft and cannot be
  // replaced or removed when the backend contract cannot be read.
  if (existing?.ecommerceCloudAuthorityGeneration && !cloudRequired) {
    return conflictResult('No se pudo verificar la autoridad Cloud original.');
  }

  if (remoteOrder?.financialStatus?.reviewProtected === true
    || remoteOrder?.financialStatus?.financialState === 'review_protected') {
    return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED,
      message: 'Este pedido tiene una revisión financiera protegida y no puede prepararse.' };
  }

  if (!cloudRequired && initialRemoteStatus === 'prepared' && initialRemoteOwner && initialRemoteToken
    && localMatchesPreparedRemote({ local: existing, remoteOrder, draftId, licenseIdentity })) {
    activeOrders.updateOrder(draftId, {
      ecommerceOperationalStatus: remoteOrder.fulfillment?.internalStatus
        || remoteOrder.fulfillment?.status
        || existing.ecommerceOperationalStatus
        || 'accepted'
    });
    activeOrders.switchOrder(draftId);
    return { success: true, created: false, draftId, order: existing };
  }

  const pendingKey = pendingCloudAuthorityKey(licenseIdentity, order.id);
  const pendingCloud = pendingCloudAuthorities.get(pendingKey) || null;
  const knownCloudIdentity = existing?.ecommerceCloudAuthorityGeneration
    ? existing
    : pendingCloud;
  let cloudAuthority = null;
  let cloudHandle = null;
  let cloudRecoveryMode = null;
  let cloudIdentityToRecover = null;
  let predecessor = null;
  let successor = false;
  if (cloudRequired && knownCloudIdentity) {
    try {
      cloudHandle = actorRuntimeController.capture('pos');
      cloudHandle.assertCurrent('pos');
      const recoveryIdentity = {
        ecommerceLicenseIdentity: knownCloudIdentity.ecommerceLicenseIdentity || knownCloudIdentity.licenseIdentity,
        ecommerceOrderId: knownCloudIdentity.ecommerceOrderId || knownCloudIdentity.orderId,
        ecommerceCloudAuthorityGeneration: knownCloudIdentity.ecommerceCloudAuthorityGeneration || knownCloudIdentity.generation,
        ecommerceConversionAttemptId: knownCloudIdentity.ecommerceConversionAttemptId || knownCloudIdentity.attemptId,
        ecommerceClaimToken: knownCloudIdentity.ecommerceClaimToken || knownCloudIdentity.claimToken,
        ecommerceConversionActorIdentity: knownCloudIdentity.ecommerceConversionActorIdentity || knownCloudIdentity.actorKey,
        ecommerceCloudAuthorityDeviceRef: knownCloudIdentity.ecommerceCloudAuthorityDeviceRef || knownCloudIdentity.deviceRef,
        ecommerceCloudLocalDeviceRef: knownCloudIdentity.ecommerceCloudLocalDeviceRef || knownCloudIdentity.localDeviceRef,
        ecommerceCloudTenantOpaqueId: knownCloudIdentity.ecommerceCloudTenantOpaqueId || knownCloudIdentity.tenantOpaqueId,
        ecommerceCloudTenantDatabaseName: knownCloudIdentity.ecommerceCloudTenantDatabaseName || knownCloudIdentity.tenantDatabaseName
      };
      if (recoveryIdentity.ecommerceLicenseIdentity !== licenseIdentity
        || recoveryIdentity.ecommerceOrderId !== order.id
        || !recoveryIdentity.ecommerceCloudAuthorityGeneration
        || !recoveryIdentity.ecommerceClaimToken
        || recoveryIdentity.ecommerceConversionActorIdentity !== cloudHandle.actorKey
        || recoveryIdentity.ecommerceCloudLocalDeviceRef !== cloudHandle.deviceRef
        || recoveryIdentity.ecommerceCloudTenantOpaqueId !== cloudHandle.tenant?.opaqueId
        || recoveryIdentity.ecommerceCloudTenantDatabaseName !== cloudHandle.tenant?.databaseName) {
        return conflictResult('La identidad local no coincide con la preparación Cloud protegida.');
      }
      cloudIdentityToRecover = recoveryIdentity;
      cloudAuthority = await getEcommerceCloudAuthority({
        licenseDetails,
        orderId: order.id,
        generation: recoveryIdentity.ecommerceCloudAuthorityGeneration,
        claimToken: recoveryIdentity.ecommerceClaimToken
      });
      cloudHandle.assertCurrent('pos');
    } catch {
      return staleResult();
    }
    if (!isPreparationCurrent()) return staleResult();
    if (cloudAuthority?.success !== true) {
      return { ...conflictResult('No se pudo verificar la identidad de la preparación Cloud. Vuelve a cargar el pedido.'),
        causeCode: cloudAuthority?.code || null };
    }
    if (cloudAuthority.generation !== cloudIdentityToRecover.ecommerceCloudAuthorityGeneration
      || cloudAuthority.attemptId !== cloudIdentityToRecover.ecommerceConversionAttemptId
      || cloudAuthority.actorKey !== cloudHandle.actorKey
      || cloudAuthority.deviceRef !== cloudIdentityToRecover.ecommerceCloudAuthorityDeviceRef
      || cloudAuthority.draftId !== draftId
      || cloudAuthority.reservedSaleId !== draftId
      || cloudAuthority.conversionKey !== `ecommerce:${order.id}`) {
      return conflictResult('La identidad remota no coincide con la preparación Cloud guardada.');
    }
    if (cloudAuthority.state === 'cloud_preparing' && cloudAuthority.preparationEligible === true
      && cloudAuthority.orderStatus === 'accepted' && cloudAuthority.draftStatus === 'prepared'
      && cloudAuthority.conversionStatus === 'reserved') {
      cloudRecoveryMode = 'same-attempt';
      const knownPredecessor = {
        predecessorGeneration: knownCloudIdentity.predecessorGeneration || null,
        predecessorAttemptId: knownCloudIdentity.predecessorAttemptId || null,
        predecessorFinancialKey: knownCloudIdentity.predecessorFinancialKey || null,
        predecessorRequestHash: knownCloudIdentity.predecessorRequestHash || null,
        predecessorRequestDigest: knownCloudIdentity.predecessorRequestDigest || null,
        predecessorTerminalResolution: knownCloudIdentity.predecessorTerminalResolution || null
      };
      cloudAuthority = {
        success: true,
        generation: cloudAuthority.generation,
        attemptId: cloudAuthority.attemptId,
        claimToken: cloudIdentityToRecover.ecommerceClaimToken,
        actorKey: cloudAuthority.actorKey,
        deviceRef: cloudAuthority.deviceRef,
        ...knownPredecessor
      };
      if (existing?.ecommerceCloudAuthorityGeneration) {
        activeOrders.switchOrder(draftId);
        return { success: true, created: false, draftId, order: existing, cloudPreparationPending: true };
      }
    } else if (cloudTerminalStates.has(cloudAuthority.state)) {
      if (cloudAuthority.successorEligible !== true) {
        return conflictResult('El contrato Cloud no confirma que pueda iniciarse un sucesor seguro. Actualiza la verificación de autoridad antes de continuar.');
      }
      if (!isCloudOrderSnapshotForSuccessor(remoteOrder, cloudAuthority, draftId)) {
        return conflictResult('La reserva o el estado financiero Cloud no permiten preparar un sucesor. Recarga el pedido o solicita revisión.');
      }
      cloudRecoveryMode = 'successor';
    } else {
      return conflictResult('La preparación Cloud no está en un estado verificable para continuar. Recarga el pedido o solicita revisión.');
    }
  } else if (cloudRequired && ['claimed', 'prepared'].includes(initialRemoteStatus)) {
    return conflictResult('No se pudo acreditar la identidad del intento Cloud existente. Recarga el pedido antes de continuar.');
  } else if (!cloudRequired && ['claimed', 'prepared'].includes(initialRemoteStatus) && !initialRemoteOwner) {
    if (existing?.origin === 'ecommerce') removeLocalDraft(draftId);
    return initialRemoteStatus === 'prepared'
      ? { success: false, refreshRequired: true, code: 'ECOMMERCE_POS_DRAFT_ALREADY_PREPARED',
        message: 'Este pedido fue preparado en otro dispositivo.' }
      : { success: false, refreshRequired: true, code: 'ECOMMERCE_POS_DRAFT_IN_PROGRESS',
        message: 'Este pedido está en preparación en otro dispositivo.' };
  }

  if (cloudRequired && !knownCloudIdentity && !['none', 'released'].includes(initialRemoteStatus)) {
    return conflictResult('No se pudo acreditar la identidad del intento Cloud existente. Recarga el pedido antes de continuar.');
  }

  const hasOwnedPreparedAttempt = initialRemoteStatus === 'prepared' && initialRemoteOwner && initialRemoteToken;
  const needsCash = cloudRecoveryMode !== 'same-attempt' && !hasOwnedPreparedAttempt;
  if (needsCash) {
    const cashGate = await verifyEcommercePosPreparationCash({ expectedContext: expectedCashContext });
    if (!isPreparationCurrent()) return staleResult();
    if (cashGate.status !== 'open') {
      return {
        success: false,
        code: cashGate.code || ECOMMERCE_POS_CASH_REQUIRED,
        message: cashGate.message,
        cashContext: cashGate.context || null
      };
    }
  }

  if (!isPreparationCurrent()) return staleResult();
  activeOrders = useActiveOrders.getState();
  existing = activeOrders.activeOrders.get(draftId);
  if (isCommerciallyParkedCheckout(existing)) {
    return { success: false, code: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED, message: 'Este pedido permanece protegido para revisión.' };
  }

  const commercialLimit = startState.enableMultipleOrders === true ? 10 : 1;
  if (!existing && countCommercialOrders(activeOrders.activeOrders) >= commercialLimit) {
    return {
      success: false,
      code: PREPARE_FAILED,
      message: commercialLimit === 1
        ? 'Termina la orden activa antes de preparar un pedido ecommerce.'
        : 'Cierra una orden activa antes de preparar este pedido.'
    };
  }

  if (cloudRequired && cloudRecoveryMode !== 'same-attempt') {
    if (!isPreparationCurrent()) return staleResult();
    try {
      cloudHandle = cloudHandle || actorRuntimeController.capture('pos');
      cloudHandle.assertCurrent('pos');
      cloudAuthority = await prepareEcommerceCloudAuthority({ licenseDetails, orderId: order.id });
      if (cloudAuthority?.success === true) {
        pendingCloudAuthorities.set(pendingKey, {
          licenseIdentity,
          orderId: order.id,
          generation: cloudAuthority.generation,
          attemptId: cloudAuthority.attemptId,
          claimToken: cloudAuthority.claimToken,
          actorKey: cloudAuthority.actorKey,
          deviceRef: cloudAuthority.deviceRef,
          localDeviceRef: cloudHandle.deviceRef,
          tenantOpaqueId: cloudHandle.tenant?.opaqueId,
          tenantDatabaseName: cloudHandle.tenant?.databaseName,
          predecessorGeneration: cloudAuthority.predecessorGeneration || null,
          predecessorAttemptId: cloudAuthority.predecessorAttemptId || null,
          predecessorFinancialKey: cloudAuthority.predecessorFinancialKey || null,
          predecessorRequestHash: cloudAuthority.predecessorRequestHash || null,
          predecessorRequestDigest: cloudAuthority.predecessorRequestDigest || null,
          predecessorTerminalResolution: cloudAuthority.predecessorTerminalResolution || null
        });
      }
      cloudHandle.assertCurrent('pos');
    } catch {
      return { ...staleResult(), preserveEcommerceReservation: true, cloudPreparationPending: true };
    }
    if (!isPreparationCurrent()) return { ...staleResult(), preserveEcommerceReservation: true, cloudPreparationPending: true };
    if (cloudAuthority.success !== true) return cloudAuthority;
    if (cloudAuthority.actorKey !== cloudHandle.actorKey || !cloudHandle.deviceRef) return conflictResult('El actor Cloud no coincide con el contexto local.');
    if (cloudRecoveryMode === 'same-attempt'
      && (cloudAuthority.generation !== cloudIdentityToRecover.ecommerceCloudAuthorityGeneration
        || cloudAuthority.attemptId !== cloudIdentityToRecover.ecommerceConversionAttemptId
        || cloudAuthority.claimToken !== cloudIdentityToRecover.ecommerceClaimToken)) {
      return conflictResult('La operación Cloud devolvió otra identidad protegida. Continúa con revisión antes de reabrirla.');
    }
    predecessor = cloudAuthority.predecessorGeneration ? {
      generation: cloudAuthority.predecessorGeneration,
      attemptId: cloudAuthority.predecessorAttemptId,
      financialKey: cloudAuthority.predecessorFinancialKey,
      requestHash: cloudAuthority.predecessorRequestHash,
      requestDigest: cloudAuthority.predecessorRequestDigest,
      terminalResolution: cloudAuthority.predecessorTerminalResolution
    } : null;
    successor = Boolean(existing && predecessor
      && matchesCloudSuccessorPredecessor(existing, predecessor, cloudHandle));
    if (cloudRecoveryMode === 'successor' && (!predecessor
      || predecessor.generation !== cloudIdentityToRecover.ecommerceCloudAuthorityGeneration
      || !successor)) {
      return conflictResult('La respuesta no acredita el sucesor autorizado de esta preparación Cloud.');
    }
    if (predecessor && existing?.ecommerceCloudAuthorityGeneration === predecessor.generation && !successor) {
      return conflictResult('La generación anterior conserva una escritura local pendiente; continúa con revisión antes de reabrirla.');
    }
    if (existing && (existing.ecommerceCloudAuthorityGeneration !== cloudAuthority.generation
      || existing.ecommerceConversionAttemptId !== cloudAuthority.attemptId
      || existing.ecommerceClaimToken !== cloudAuthority.claimToken) && !successor) {
      return conflictResult('El borrador local no coincide con la generación Cloud original.');
    }
    // The server performed claim/confirm/begin in one transaction. Its
    // legacy snapshot deliberately hides the token; only this response
    // provides the original protected preparation identity.
    remoteOrder = {
      ...remoteOrder,
      posDraft: { ...remoteOrder.posDraft, status: 'prepared', draftId,
        isClaimedByCurrentActor: true, claimToken: cloudAuthority.claimToken },
      fulfillment: { ...remoteOrder.fulfillment, internalStatus: 'preparing' }
    };
  }

  const remoteStatus = remoteOrder?.posDraft?.status || 'none';
  const isRemoteOwner = remoteOrder?.posDraft?.isClaimedByCurrentActor === true;
  const remoteToken = remoteOrder?.posDraft?.claimToken || null;

  if (!cloudAuthority && localMatchesPreparedRemote({ local: existing, remoteOrder, draftId, licenseIdentity })) {
    activeOrders.updateOrder(draftId, {
      ecommerceOperationalStatus: remoteOrder.fulfillment?.internalStatus
        || remoteOrder.fulfillment?.status
        || existing.ecommerceOperationalStatus
        || 'accepted'
    });
    activeOrders.switchOrder(draftId);
    return { success: true, created: false, draftId, order: existing };
  }

  if (!cloudAuthority && existing?.origin === 'ecommerce') {
    removeLocalDraft(draftId);
  }

  if (remoteStatus === 'prepared' && isRemoteOwner && remoteOrder?.posDraft?.draftId !== draftId) {
    return conflictResult('El identificador remoto del borrador no coincide con la copia local. Recarga el pedido.');
  }

  if (remoteStatus === 'prepared' && !isRemoteOwner) {
    return {
      success: false,
      refreshRequired: true,
      code: 'ECOMMERCE_POS_DRAFT_ALREADY_PREPARED',
      message: 'Este pedido fue preparado en otro dispositivo.'
    };
  }

  if (remoteStatus === 'claimed' && !isRemoteOwner) {
    return {
      success: false,
      refreshRequired: true,
      code: 'ECOMMERCE_POS_DRAFT_IN_PROGRESS',
      message: 'Este pedido está en preparación en otro dispositivo.'
    };
  }

  if (!['none', 'released', 'claimed', 'prepared'].includes(remoteStatus)) {
    return conflictResult();
  }

  if (['claimed', 'prepared'].includes(remoteStatus) && (!isRemoteOwner || !remoteToken)) {
    return conflictResult();
  }

  let claimToken = isRemoteOwner ? remoteToken : null;

  if (!claimToken) {
    if (!isPreparationCurrent()) return staleResult();
    const claimResult = await claimEcommerceOrderPosDraft({
      licenseDetails,
      orderId: remoteOrder.id,
      requestKey: createRequestKey(remoteOrder.id)
    });
    if (!isPreparationCurrent()) {
      return { ...staleResult(), preserveEcommerceReservation: true, claimRecoveryRequired: true };
    }
    if (claimResult.success === false) return claimResult;
    remoteOrder = claimResult.order;
    claimToken = remoteOrder?.posDraft?.claimToken;
  }

  if (!claimToken) return { success: false, code: PREPARE_FAILED };
  const failAfterClaim = async (failure, reason) => {
    if (cloudAuthority) return { ...failure, preserveEcommerceReservation: true, cloudPreparationPending: true };
    const cleanup = await cleanupClaimAfterFailure({
      licenseDetails,
      orderId: remoteOrder.id,
      draftId,
      claimToken,
      licenseIdentity,
      reason
    });
    return { ...failure, releaseRecoveryRequired: !cleanup.released };
  };

  if (!isPreparationCurrent()) {
    return { ...staleResult(), preserveEcommerceReservation: true, claimRecoveryRequired: true };
  }

  const initialCatalogReadiness = getTenantRuntimeReadiness();
  if (!initialCatalogReadiness.ready) {
    return failAfterClaim({
      success: false,
      refreshRequired: true,
      code: CATALOG_NOT_READY,
      message: 'El catálogo local aún no está disponible. Recarga el POS antes de preparar el pedido.'
    }, 'catalog_not_ready');
  }

  const sourceProductIds = [...new Set((remoteOrder.items || [])
    .map((item) => String(item?.sourceProductId || '').trim())
    .filter(Boolean))];
  const productsById = new Map();
  try {
    for (const sourceProductId of sourceProductIds) {
      if (!isPreparationCurrent()) return { ...staleResult(), preserveEcommerceReservation: true, claimRecoveryRequired: true };

      const beforeReadiness = getTenantRuntimeReadiness();
      if (!beforeReadiness.ready) {
        return failAfterClaim({
          success: false,
          refreshRequired: true,
          code: CATALOG_NOT_READY,
          message: 'El catálogo local dejó de estar disponible. Recarga el POS antes de preparar el pedido.'
        }, 'catalog_not_ready');
      }
      if (!sameCatalogRuntime(initialCatalogReadiness, beforeReadiness)) {
        return { ...staleResult(), preserveEcommerceReservation: true, claimRecoveryRequired: true };
      }

      const product = await queryPosCatalogProductById(sourceProductId);
      if (!isPreparationCurrent()) return { ...staleResult(), preserveEcommerceReservation: true, claimRecoveryRequired: true };

      const afterReadiness = getTenantRuntimeReadiness();
      if (!afterReadiness.ready) {
        return failAfterClaim({
          success: false,
          refreshRequired: true,
          code: CATALOG_NOT_READY,
          message: 'El catálogo local dejó de estar disponible. Recarga el POS antes de preparar el pedido.'
        }, 'catalog_not_ready');
      }
      if (!sameCatalogRuntime(initialCatalogReadiness, afterReadiness)) {
        return { ...staleResult(), preserveEcommerceReservation: true, claimRecoveryRequired: true };
      }

      if (product) productsById.set(sourceProductId, product);
    }
  } catch (error) {
    if (!isPreparationCurrent()) return { ...staleResult(), preserveEcommerceReservation: true, claimRecoveryRequired: true };
    const readiness = getTenantRuntimeReadiness();
    if (
      error?.code === 'TENANT_RUNTIME_STALE_HANDLE'
      || (readiness.ready && !sameCatalogRuntime(initialCatalogReadiness, readiness))
    ) {
      return { ...staleResult(), preserveEcommerceReservation: true, claimRecoveryRequired: true };
    }
    if (!readiness.ready || error?.code === 'TENANT_RUNTIME_NOT_READY') {
      return failAfterClaim({
        success: false,
        refreshRequired: true,
        code: CATALOG_NOT_READY,
        message: 'El catálogo local no está listo. Recarga el POS antes de preparar el pedido.'
      }, 'catalog_not_ready');
    }
    return failAfterClaim({
      success: false,
      code: CATALOG_READ_FAILED,
      message: 'No se pudo consultar el producto en el catálogo local.'
    }, 'catalog_read_failed');
  }

  if (!isPreparationCurrent()) return { ...staleResult(), preserveEcommerceReservation: true, claimRecoveryRequired: true };

  const mapped = mapEcommerceOrderToPosDraft({
    order: remoteOrder,
    products: [...productsById.values()],
    licenseIdentity,
    claimToken
  });
  if (mapped.success === false) {
    if (!isPreparationCurrent()) return { ...staleResult(), preserveEcommerceReservation: true, claimRecoveryRequired: true };
    if (cloudAuthority) return failAfterClaim(mapped, 'product_missing');
    const cleanup = await cleanupClaimAfterFailure({
      licenseDetails,
      orderId: remoteOrder.id,
      draftId,
      claimToken,
      licenseIdentity,
      reason: 'product_missing'
    });
    return { ...mapped, releaseRecoveryRequired: !cleanup.released };
  }

  if (cloudAuthority) {
    // The existing catalog mapping is retained, but no legacy cleanup may
    // erase a protected generation. Commit to SALES before presenting it.
    try {
      if (!isPreparationCurrent()) return { ...staleResult(), preserveEcommerceReservation: true, cloudPreparationPending: true };
      cloudHandle.assertCurrent('pos');
      const persisted = await useActiveOrders.getState().persistEcommerceCloudPreparation({
        ...mapped.draft,
        ecommerceCloudAuthorityGeneration: cloudAuthority.generation,
        ecommerceCloudAuthorityState: 'cloud_preparing',
        ecommerceCloudAuthorityDeviceRef: cloudAuthority.deviceRef,
        ecommerceConversionAttemptId: cloudAuthority.attemptId,
        ecommerceConversionActorIdentity: cloudAuthority.actorKey,
        ecommerceRemoteConversionStatus: 'reserved',
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceCheckoutGateCode: 'ECOMMERCE_CLOUD_CHECKOUT_INTEGRATION_PENDING'
      }, cloudHandle, successor ? predecessor : null);
      cloudHandle.assertCurrent('pos');
      if (!isPreparationCurrent()) return { ...staleResult(), preserveEcommerceReservation: true, cloudPreparationPending: true };
      if (persisted?.success !== true) return failAfterClaim(persisted || conflictResult(), 'local_prepare_failed');
      pendingCloudAuthorities.delete(pendingKey);
      return { ...persisted, draftId, cloudPreparationPending: true };
    } catch {
      return failAfterClaim({ success: false, code: 'ECOMMERCE_CHECKOUT_STATE_PERSIST_FAILED',
        message: 'La preparación Cloud permanece protegida. Recupera el mismo pedido para reintentar el guardado.' }, 'local_prepare_failed');
    }
  }
  if (!isPreparationCurrent()) return { ...staleResult(), preserveEcommerceReservation: true, claimRecoveryRequired: true };
  const upsertResult = useActiveOrders.getState().upsertEcommerceDraft(mapped.draft);
  if (upsertResult.success === false) {
    const cleanup = await cleanupClaimAfterFailure({
      licenseDetails,
      orderId: remoteOrder.id,
      draftId,
      claimToken,
      licenseIdentity,
      reason: 'local_prepare_failed'
    });
    return { ...upsertResult, releaseRecoveryRequired: !cleanup.released };
  }

  if (!isPreparationCurrent()) {
    return { ...staleResult(), preserveEcommerceReservation: true, claimRecoveryRequired: true };
  }

  if (remoteOrder.posDraft?.status !== 'prepared') {
    if (!isPreparationCurrent()) return { ...staleResult(), preserveEcommerceReservation: true, claimRecoveryRequired: true };
    const confirmResult = await confirmEcommerceOrderPosDraft({
      licenseDetails,
      orderId: remoteOrder.id,
      claimToken,
      draftId
    });
    if (!isPreparationCurrent()) return { ...staleResult(), preserveEcommerceReservation: true, claimRecoveryRequired: true };
    if (confirmResult.success === false) {
      const cleanup = await cleanupClaimAfterFailure({
        licenseDetails,
        orderId: remoteOrder.id,
        draftId,
        claimToken,
        licenseIdentity,
        reason: 'confirm_failed'
      });
      return { ...confirmResult, releaseRecoveryRequired: !cleanup.released };
    }
    useActiveOrders.getState().updateOrder(draftId, {
      ecommerceOperationalStatus: confirmResult.order?.fulfillment?.internalStatus
        || confirmResult.order?.fulfillment?.status
        || 'preparing'
    });
  }

  if (!isPreparationCurrent()) {
    return { ...staleResult(), preserveEcommerceReservation: true, claimRecoveryRequired: true };
  }

  releaseRecoveryClaims.delete(remoteOrder.id);
  useActiveOrders.getState().updateEcommerceDraftStatus(draftId, 'prepared');
  return {
    success: true,
    created: upsertResult.created,
    draftId,
    order: useActiveOrders.getState().activeOrders.get(draftId)
  };
}

export function prepareEcommerceOrderPosDraft({ order, expectedCashContext = null, isRequestCurrent = null } = {}) {
  const contextIdentity = getEcommercePosContextIdentity(useAppStore.getState());
  const key = `${contextIdentity || 'none'}:${order?.id || 'missing'}`;
  if (preparePromises.has(key)) return preparePromises.get(key);

  const request = runPrepareEcommerceOrderPosDraft({ order, expectedCashContext, isRequestCurrent });
  preparePromises.set(key, request);
  return request.finally(() => {
    if (preparePromises.get(key) === request) preparePromises.delete(key);
  });
}
