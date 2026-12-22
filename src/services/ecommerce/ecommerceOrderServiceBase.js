import {
  ECOMMERCE_ORDER_ACTION_FAILED,
  ECOMMERCE_ORDER_NOT_FOUND,
  ECOMMERCE_POS_DRAFT_PREPARE_FAILED
} from './ecommercePosErrorCodes';
import { supabaseClient } from '../supabase';
import { buildPosSyncAuthContext } from '../sync/posSyncClient';
import Logger from '../Logger';
import {
  isEcommerceDeliveryAddressRecord,
  normalizeEcommerceDeliveryAddress
} from '../../utils/ecommerceDeliveryAddress';

const SAFE_MESSAGES = Object.freeze({
  ECOMMERCE_ORDERS_ACCESS_DENIED: 'No tienes permiso para administrar pedidos online.',
  ECOMMERCE_ORDERS_RPC_ACCESS_DENIED: 'No se pudo autorizar el acceso a los pedidos online. Actualiza la aplicación e intenta nuevamente.',
  ECOMMERCE_ORDER_INBOX_DISABLED: 'La bandeja de pedidos online no está disponible para esta licencia.',
  ECOMMERCE_STAFF_SESSION_REQUIRED: 'Inicia sesión como personal para administrar pedidos online.',
  ECOMMERCE_STAFF_SESSION_INVALID: 'Tu sesión de personal venció. Inicia sesión nuevamente.',
  ECOMMERCE_STAFF_PERMISSION_DENIED: 'Tu usuario no tiene permiso para administrar pedidos online.',
  ECOMMERCE_ORDERS_RATE_LIMITED: 'Hay demasiadas solicitudes. Espera un momento e intenta de nuevo.',
  ECOMMERCE_ORDER_NOT_FOUND: 'El pedido no existe o no está disponible.',
  ECOMMERCE_ORDER_INVALID_TRANSITION: 'El pedido ya no permite esta acción.',
  ECOMMERCE_ORDER_PAYMENT_REQUIRED: 'Registra el pago en Punto de Venta antes de completar el pedido.',
  ECOMMERCE_REJECTION_REASON_REQUIRED: 'Escribe un motivo de rechazo de al menos 3 caracteres.',
  ECOMMERCE_REJECTION_REASON_TOO_LONG: 'El motivo de rechazo no puede superar 300 caracteres.',
  ECOMMERCE_ACCEPT_RESERVATION_STOCK_UNAVAILABLE: 'No se puede aceptar el pedido porque la reserva expiró y el producto ya no tiene existencia disponible.',
  ECOMMERCE_RESERVATION_REVALIDATION_REQUIRED: 'El stock debe verificarse nuevamente antes de continuar con este pedido.',
  ECOMMERCE_FULFILLMENT_RESERVATION_REQUIRED: 'El pedido requiere una reserva de stock activa para continuar. Revalida el stock e inténtalo nuevamente.',
  ECOMMERCE_POS_DRAFT_IN_PROGRESS: 'Este pedido ya está siendo preparado en otro dispositivo.',
  ECOMMERCE_POS_DRAFT_ALREADY_PREPARED: 'Este pedido ya tiene un borrador preparado en Punto de Venta.',
  ECOMMERCE_POS_DRAFT_CLAIM_EXPIRED: 'La reserva para preparar este pedido venció. Intenta nuevamente.',
  ECOMMERCE_POS_DRAFT_TOKEN_INVALID: 'No se pudo validar la reserva de este borrador.',
  ECOMMERCE_POS_DRAFT_PERMISSION_DENIED: 'Necesitas permisos de ecommerce y Punto de Venta para preparar este pedido.',
  ECOMMERCE_POS_CASH_REQUIRED: 'Abre Caja para pasar pedidos en línea al Punto de Venta.',
  ECOMMERCE_POS_DRAFT_PRODUCT_MISSING: 'Uno o más productos del pedido ya no están disponibles en el Punto de Venta.',
  ECOMMERCE_POS_DRAFT_PREPARE_FAILED: 'No se pudo preparar el pedido en Punto de Venta.',
  ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED: 'Este pedido tiene un cobro en revisión y no puede liberarse todavía. Verifica la venta antes de continuar.',
  ECOMMERCE_ORDER_ACTION_FAILED: 'No se pudo completar la acción sobre el pedido.',
  INVALID_RPC_RESPONSE: 'El servidor devolvió una respuesta inválida.',
  ECOMMERCE_ORDERS_NETWORK_UNAVAILABLE: 'No se pudo actualizar los pedidos por un problema temporal de conexión. Conservamos la información disponible e intentaremos nuevamente.',
  ECOMMERCE_ORDERS_STALE_RESPONSE: 'La acción dejó de estar vigente antes de enviarse al servidor.',
  SUPABASE_NOT_CONFIGURED: 'No se pudo conectar con el servicio de pedidos.',
  LICENSE_KEY_REQUIRED: 'No hay una licencia activa para cargar pedidos.',
  ECOMMERCE_ORDERS_AUTH_CONTEXT_INCOMPLETE: 'No se pudo confirmar este dispositivo. Vuelve a validar la licencia.'
});

const READ_RPC_NAMES = new Set([
  'ecommerce_admin_list_orders',
  'ecommerce_admin_get_order',
  'ecommerce_get_pos_cloud_authority_v1',
  'ecommerce_get_pos_cloud_preparation_v2'
]);
const NETWORK_UNAVAILABLE_CODE = 'ECOMMERCE_ORDERS_NETWORK_UNAVAILABLE';
const READ_RPC_RETRY_DELAY_MS = 150;
const NETWORK_ERROR_PATTERN = /failed to fetch|networkerror|network request failed|err_connection_closed|err_network_changed|err_internet_disconnected|load failed/i;
let waitForReadRpcRetry = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs));

const parsePayload = (data) => {
  if (typeof data === 'string') {
    try {
      return JSON.parse(data);
    } catch {
      return { success: false, code: 'INVALID_RPC_RESPONSE' };
    }
  }
  return data && typeof data === 'object' ? data : { success: false, code: 'INVALID_RPC_RESPONSE' };
};

const safeNumber = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const safeText = (value, fallback = '') => (
  typeof value === 'string' ? value : fallback
);

const normalizeCode = (payload = {}) => safeText(payload.code, payload.success === false ? ECOMMERCE_ORDER_ACTION_FAILED : '');

const normalizeFailure = (payload = {}) => {
  const code = normalizeCode(payload);
  return {
    success: false,
    code,
    message: SAFE_MESSAGES[code] || SAFE_MESSAGES.ECOMMERCE_ORDER_ACTION_FAILED
  };
};

const normalizeOrderSummary = (order = {}) => ({
  id: safeText(order.id),
  code: safeText(order.code),
  status: safeText(order.status, 'new'),
  customerName: safeText(order.customerName),
  fulfillmentMethod: safeText(order.fulfillmentMethod, 'pickup'),
  itemCount: safeNumber(order.itemCount),
  total: safeNumber(order.total),
  currency: safeText(order.currency, 'MXN'),
  createdAt: order.createdAt || null,
  seenAt: order.seenAt || null,
  acceptedAt: order.acceptedAt || null,
  rejectedAt: order.rejectedAt || null,
  fulfillmentStatus: safeText(order.fulfillmentStatus),
  paymentStatus: safeText(order.paymentStatus, 'pending'),
  paymentRegistered: Boolean(order.paymentRegistered),
  posConversionStatus: safeText(order.posConversionStatus, 'idle'),
  posVisibilityStatus: safeText(order.posVisibilityStatus),
  stockReservationStatus: safeText(order.stockReservationStatus, 'not_applicable'),
  stockReservationPhase: safeText(order.stockReservationPhase) || null,
  checkoutReservationExpiresAt: order.checkoutReservationExpiresAt || null,
  fulfillmentHoldExpiresAt: order.fulfillmentHoldExpiresAt || null,
  financialStatus: normalizeFinancialStatus(order.financialStatus)
});

const normalizeCounts = (counts = {}) => ({
  new: safeNumber(counts.new),
  seen: safeNumber(counts.seen),
  pending: safeNumber(counts.pending),
  accepted: safeNumber(counts.accepted),
  rejected: safeNumber(counts.rejected),
  closed: safeNumber(counts.closed),
  total: safeNumber(counts.total)
});

const normalizePagination = (pagination = {}) => ({
  limit: Math.min(Math.max(safeNumber(pagination.limit, 50), 1), 100),
  offset: Math.max(safeNumber(pagination.offset), 0),
  hasMore: Boolean(pagination.hasMore)
});

const normalizeItem = (item = {}) => ({
  id: safeText(item.id),
  sourceProductId: safeText(item.sourceProductId),
  publishedProductId: safeText(item.publishedProductId),
  productName: safeText(item.productName, 'Producto'),
  unitPrice: safeNumber(item.unitPrice),
  quantity: safeNumber(item.quantity),
  lineTotal: safeNumber(item.lineTotal),
  options: item.options && typeof item.options === 'object' && !Array.isArray(item.options)
    ? item.options
    : {}
});

const normalizeEvent = (event = {}) => ({
  eventType: safeText(event.eventType),
  actorType: safeText(event.actorType, 'system'),
  actorLabel: safeText(event.actorLabel, 'Sistema'),
  message: safeText(event.message),
  payload: event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
    ? event.payload
    : {},
  createdAt: event.createdAt || null
});

const normalizeFulfillment = (fulfillment = {}) => ({
  status: safeText(fulfillment?.status),
  internalStatus: safeText(fulfillment?.internalStatus),
  version: Math.max(0, Math.floor(safeNumber(fulfillment?.version))),
  updatedAt: fulfillment?.updatedAt || null,
  publicMessage: safeText(fulfillment?.publicMessage),
  paymentRegistered: Boolean(fulfillment?.paymentRegistered)
});

const normalizeStockReservation = (reservation = {}) => ({
  status: safeText(reservation?.status, 'not_applicable'),
  phase: safeText(reservation?.phase) || null,
  checkoutExpiresAt: reservation?.checkoutExpiresAt || null,
  fulfillmentHoldExpiresAt: reservation?.fulfillmentHoldExpiresAt || null,
  fulfillmentHoldMinutes: Math.max(0, Math.floor(safeNumber(reservation?.fulfillmentHoldMinutes))) || null
});

const FINANCIAL_STATES = new Set([
  'not_started', 'financial_operation_resolved', 'financial_result_unknown',
  'review_protected', 'sale_confirmed_pending_reconciliation', 'converted_sale'
]);
const CLAIM_STATES = new Set(['none', 'active', 'expired']);
const RESERVATION_STATES = new Set(['not_applicable', 'pending', 'reserved', 'released', 'failed', 'expired', 'active']);
const OPERATION_STATES = new Set(['processing', 'completed', 'cancelled', 'failed', 'aborted', 'blocked', 'conflict']);

const normalizeProtectedReview = (review = {}) => {
  if (review?.state !== 'review_protected' || review?.financialMode !== 'unknown') return null;
  return {
    orderId: safeText(review.orderId),
    ecommerceOrderId: safeText(review.ecommerceOrderId),
    generation: safeText(review.generation),
    state: 'review_protected',
    financialMode: 'unknown',
    protectedAt: review.protectedAt || null,
    protectedByActorKey: safeText(review.protectedByActorKey) || null,
    protectedByDeviceRef: safeText(review.protectedByDeviceRef) || null,
    originalConversionAttemptId: safeText(review.originalConversionAttemptId) || null,
    originalConversionSaleId: safeText(review.originalConversionSaleId) || null,
    originalDraftId: safeText(review.originalDraftId) || null,
    dispatchAuthorized: false,
    terminalResolutionAuthorized: false,
    terminalResolution: null
  };
};

const normalizeFinancialStatus = (financial = {}) => {
  const financialState = FINANCIAL_STATES.has(financial.financialState)
    ? financial.financialState
    : 'not_started';
  return {
    claimState: CLAIM_STATES.has(financial.claimState) ? financial.claimState : 'none',
    reservationState: RESERVATION_STATES.has(financial.reservationState)
      ? financial.reservationState
      : 'not_applicable',
    financialState,
    reconciliationAuthorized: financial.reconciliationAuthorized === true,
    reviewProtected: financial.reviewProtected === true || financialState === 'review_protected',
    reviewGeneration: safeText(financial.reviewGeneration) || null,
    reviewProtectedAt: financial.reviewProtectedAt || null,
    conversionState: safeText(financial.conversionState, 'idle'),
    operationState: OPERATION_STATES.has(financial.operationState) ? financial.operationState : null,
    operationResolved: financial.operationResolved === true,
    saleId: safeText(financial.saleId) || null,
    saleFolio: safeText(financial.saleFolio) || null,
    financialOperationId: safeText(financial.financialOperationId) || null,
    salePaymentStatus: safeText(financial.salePaymentStatus) || null,
    saleTotal: financial.saleTotal === null || financial.saleTotal === undefined
      ? null
      : safeNumber(financial.saleTotal),
    evidenceAt: financial.evidenceAt || null,
    review: normalizeProtectedReview(financial.review)
  };
};

const normalizeOrderDeliveryAddress = (value) => {
  if (!isEcommerceDeliveryAddressRecord(value)) return null;
  const address = normalizeEcommerceDeliveryAddress(value);
  return address.street || address.neighborhood || address.municipality
    || address.state || address.postalCode || address.reference
    ? address
    : null;
};

const normalizeCustomer = (customer = {}, fulfillmentMethod = 'pickup') => {
  const deliveryAddress = fulfillmentMethod === 'delivery'
    ? normalizeOrderDeliveryAddress(customer?.deliveryAddress)
    : null;
  return {
    name: safeText(customer?.name).slice(0, 120),
    phone: safeText(customer?.phone).slice(0, 40),
    address: safeText(customer?.address).slice(0, 500) || null,
    notes: safeText(customer?.notes).slice(0, 1000) || null,
    ...(deliveryAddress ? { deliveryAddress } : {})
  };
};

const normalizeDetail = (order = {}) => {
  const fulfillmentMethod = safeText(order.fulfillmentMethod, 'pickup');
  return {
    id: safeText(order.id),
    code: safeText(order.code),
    licenseIdentity: safeText(order.licenseIdentity),
    status: safeText(order.status, 'new'),
    channel: safeText(order.channel, 'public_store'),
    fulfillmentMethod,
    customer: normalizeCustomer(order.customer, fulfillmentMethod),
    totals: {
      subtotal: safeNumber(order.totals?.subtotal),
      deliveryFee: safeNumber(order.totals?.deliveryFee),
      discountTotal: safeNumber(order.totals?.discountTotal),
      taxTotal: safeNumber(order.totals?.taxTotal),
      total: safeNumber(order.totals?.total),
      currency: safeText(order.totals?.currency, 'MXN')
    },
    payment: {
      method: safeText(order.payment?.method, 'on_delivery'),
      status: safeText(order.payment?.status, 'pending')
    },
    timestamps: {
      createdAt: order.timestamps?.createdAt || null,
      updatedAt: order.timestamps?.updatedAt || null,
      seenAt: order.timestamps?.seenAt || null,
      acceptedAt: order.timestamps?.acceptedAt || null,
      rejectedAt: order.timestamps?.rejectedAt || null
    },
    items: Array.isArray(order.items) ? order.items.map(normalizeItem) : [],
    events: Array.isArray(order.events) ? order.events.map(normalizeEvent) : [],
    contact: {
      whatsappUrl: typeof order.contact?.whatsappUrl === 'string' && order.contact.whatsappUrl.startsWith('https://wa.me/')
        ? order.contact.whatsappUrl
        : null
    },
    ...(order.cloudPreparationRequired === true ? { cloudPreparationRequired: true } : {}),
    posDraft: {
      status: safeText(order.posDraft?.status, 'none'),
      draftId: safeText(order.posDraft?.draftId) || null,
      claimedAt: order.posDraft?.claimedAt || null,
      expiresAt: order.posDraft?.expiresAt || null,
      preparedAt: order.posDraft?.preparedAt || null,
      isClaimedByCurrentActor: Boolean(order.posDraft?.isClaimedByCurrentActor),
      claimToken: safeText(order.posDraft?.claimToken) || null
    },
    posConversion: {
      status: safeText(order.posConversion?.status, 'idle'),
      convertedSaleId: safeText(order.posConversion?.convertedSaleId) || null,
      convertedAt: order.posConversion?.convertedAt || null
    },
    stockReservation: normalizeStockReservation(order.stockReservation),
    financialStatus: normalizeFinancialStatus(order.financialStatus),
    fulfillment: normalizeFulfillment(order.fulfillment)
  };
};

const getLicenseKey = (licenseDetails = {}) => (
  licenseDetails.license_key ||
  licenseDetails.licenseKey ||
  licenseDetails.details?.license_key ||
  licenseDetails.details?.licenseKey ||
  null
);

const buildAuthArgs = async (licenseDetails = {}) => {
  const licenseKey = getLicenseKey(licenseDetails);
  if (!licenseKey) throw new Error('LICENSE_KEY_REQUIRED');

  const authContext = await buildPosSyncAuthContext({ licenseKey });
  if (!authContext.deviceFingerprint || !authContext.securityToken) {
    throw new Error('ECOMMERCE_ORDERS_AUTH_CONTEXT_INCOMPLETE');
  }

  return {
    p_license_key: authContext.licenseKey,
    p_device_fingerprint: authContext.deviceFingerprint,
    p_security_token: authContext.securityToken,
    p_staff_session_token: authContext.staffSessionToken || null
  };
};

const logRpcFailure = (rpcName, error = {}) => {
  Logger.error('[ecommerceOrderService] RPC failed', {
    rpcName,
    code: error.code || null,
    message: error.message || null,
    details: error.details || null
  });
};

const isTransientNetworkError = (error = {}) => {
  const errorCode = safeText(error?.code).trim();
  if (errorCode && !NETWORK_ERROR_PATTERN.test(errorCode)) return false;

  return [
    errorCode,
    safeText(error?.name),
    safeText(error?.message),
    safeText(error?.details),
    safeText(error?.cause?.message)
  ].some((value) => NETWORK_ERROR_PATTERN.test(value));
};

const createSafeRpcError = (code) => {
  const safeError = new Error(code);
  safeError.code = code;
  return safeError;
};

const logNetworkFailure = (level, rpcName, attempt) => {
  Logger[level]('[ecommerceOrderService] Read RPC network failure', {
    rpcName,
    code: NETWORK_UNAVAILABLE_CODE,
    attempt
  });
};

const callRpcAttempt = async (name, args, isRequestCurrent = null) => {
  if (!supabaseClient) throw new Error('SUPABASE_NOT_CONFIGURED');

  if (typeof isRequestCurrent === 'function') {
    let current = false;
    try {
      current = isRequestCurrent() === true;
    } catch {
      current = false;
    }
    if (!current) return normalizeFailure({ code: 'ECOMMERCE_ORDERS_STALE_RESPONSE' });
  }

  const { data, error } = await supabaseClient.rpc(name, args);
  if (error) {
    if (isTransientNetworkError(error)) throw error;
    logRpcFailure(name, error);
    const code = String(error.code || '') === '42501'
      ? 'ECOMMERCE_ORDERS_RPC_ACCESS_DENIED'
      : ECOMMERCE_ORDER_ACTION_FAILED;
    throw createSafeRpcError(code);
  }

  const payload = parsePayload(data);
  if (payload.success === false) return normalizeFailure(payload);
  return payload;
};

const callRpc = async (name, args, { isRequestCurrent = null } = {}) => {
  try {
    return await callRpcAttempt(name, args, isRequestCurrent);
  } catch (error) {
    if (!isTransientNetworkError(error)) throw error;
    Logger.error('[ecommerceOrderService] RPC network failure', {
      rpcName: name,
      code: NETWORK_UNAVAILABLE_CODE,
      attempt: 1
    });
    throw createSafeRpcError(NETWORK_UNAVAILABLE_CODE);
  }
};

const callReadRpcWithRetry = async (name, args, isRequestCurrent = null) => {
  if (!READ_RPC_NAMES.has(name)) return callRpc(name, args, { isRequestCurrent });

  try {
    return await callRpcAttempt(name, args, isRequestCurrent);
  } catch (firstError) {
    if (!isTransientNetworkError(firstError)) throw firstError;

    logNetworkFailure('warn', name, 1);
    await waitForReadRpcRetry(READ_RPC_RETRY_DELAY_MS);
    if (typeof isRequestCurrent === 'function') {
      let current = false;
      try { current = isRequestCurrent() === true; } catch { current = false; }
      if (!current) return normalizeFailure({ code: 'ECOMMERCE_ORDERS_STALE_RESPONSE' });
    }

    try {
      return await callRpcAttempt(name, args, isRequestCurrent);
    } catch (retryError) {
      if (!isTransientNetworkError(retryError)) throw retryError;
      logNetworkFailure('error', name, 2);
      throw createSafeRpcError(NETWORK_UNAVAILABLE_CODE);
    }
  }
};

export const getEcommerceOrderErrorMessage = (error) => {
  const code = error?.code || error?.message || ECOMMERCE_ORDER_ACTION_FAILED;
  return SAFE_MESSAGES[code] || SAFE_MESSAGES.ECOMMERCE_ORDER_ACTION_FAILED;
};

export async function listEcommerceOrders({
  licenseDetails,
  status = 'all',
  limit = 50,
  offset = 0
} = {}) {
  try {
    const authArgs = await buildAuthArgs(licenseDetails);
    const payload = await callReadRpcWithRetry('ecommerce_admin_list_orders', {
      ...authArgs,
      p_status: safeText(status, 'all'),
      p_limit: Math.min(Math.max(safeNumber(limit, 50), 1), 100),
      p_offset: Math.max(safeNumber(offset), 0)
    });

    if (payload.success === false) return payload;
    return {
      success: true,
      orders: Array.isArray(payload.orders)
        ? payload.orders.map(normalizeOrderSummary).filter((order) => order.id)
        : [],
      counts: normalizeCounts(payload.counts),
      pagination: normalizePagination(payload.pagination),
      filter: safeText(payload.filter, status)
    };
  } catch (error) {
    const code = error?.code || error?.message || ECOMMERCE_ORDER_ACTION_FAILED;
    return { success: false, code, message: getEcommerceOrderErrorMessage(error) };
  }
}

export async function getEcommerceOrder({ licenseDetails, orderId } = {}) {
  if (!orderId) return normalizeFailure({ code: ECOMMERCE_ORDER_NOT_FOUND });
  try {
    const authArgs = await buildAuthArgs(licenseDetails);
    const payload = await callReadRpcWithRetry('ecommerce_admin_get_order', {
      ...authArgs,
      p_order_id: orderId
    });
    if (payload.success === false) return payload;
    return { success: true, order: normalizeDetail(payload.order) };
  } catch (error) {
    const code = error?.code || error?.message || ECOMMERCE_ORDER_ACTION_FAILED;
    return { success: false, code, message: getEcommerceOrderErrorMessage(error) };
  }
}

const mutateOrder = async (rpcName, { licenseDetails, orderId, reason } = {}) => {
  if (!orderId) return normalizeFailure({ code: ECOMMERCE_ORDER_NOT_FOUND });
  try {
    const authArgs = await buildAuthArgs(licenseDetails);
    const payload = await callRpc(rpcName, {
      ...authArgs,
      p_order_id: orderId,
      ...(rpcName === 'ecommerce_admin_reject_order' ? { p_reason: safeText(reason) } : {})
    });
    if (payload.success === false) return payload;
    return {
      success: true,
      changed: Boolean(payload.changed),
      order: payload.order ? normalizeOrderSummary(payload.order) : null
    };
  } catch (error) {
    const code = error?.code || error?.message || ECOMMERCE_ORDER_ACTION_FAILED;
    return { success: false, code, message: getEcommerceOrderErrorMessage(error) };
  }
};

export const markEcommerceOrderSeen = (args) => mutateOrder('ecommerce_admin_mark_order_seen', args);
export const acceptEcommerceOrder = (args) => mutateOrder('ecommerce_admin_accept_order', args);
export const rejectEcommerceOrder = (args) => mutateOrder('ecommerce_admin_reject_order', args);
export const revalidateEcommerceOrderStock = (args) => mutateOrder('ecommerce_admin_revalidate_order_stock', args);

const mutatePosDraft = async (rpcName, {
  licenseDetails,
  orderId,
  requestKey,
  claimToken,
  draftId,
  reason,
  isRequestCurrent = null
} = {}) => {
  if (!orderId) return normalizeFailure({ code: ECOMMERCE_ORDER_NOT_FOUND });

  try {
    const authArgs = await buildAuthArgs(licenseDetails);
    const payload = await callRpc(rpcName, {
      ...authArgs,
      p_order_id: orderId,
      ...(rpcName === 'ecommerce_admin_claim_pos_draft' ? { p_request_key: safeText(requestKey) } : {}),
      ...(rpcName === 'ecommerce_admin_confirm_pos_draft' ? {
        p_claim_token: safeText(claimToken) || null,
        p_draft_id: safeText(draftId)
      } : {}),
      ...(rpcName === 'ecommerce_admin_release_pos_draft' ? {
        p_claim_token: safeText(claimToken) || null,
        p_reason: safeText(reason, 'abandoned')
      } : {})
    }, { isRequestCurrent });

    if (payload.success === false) return payload;
    return {
      success: true,
      changed: Boolean(payload.changed),
      order: payload.order ? normalizeDetail(payload.order) : null
    };
  } catch (error) {
    const code = error?.code || error?.message || ECOMMERCE_POS_DRAFT_PREPARE_FAILED;
    return { success: false, code, message: getEcommerceOrderErrorMessage({ code }) };
  }
};

export const claimEcommerceOrderPosDraft = (args) => (
  mutatePosDraft('ecommerce_admin_claim_pos_draft', args)
);

export const confirmEcommerceOrderPosDraft = (args) => (
  mutatePosDraft('ecommerce_admin_confirm_pos_draft', args)
);

export const releaseEcommerceOrderPosDraft = (args) => (
  mutatePosDraft('ecommerce_admin_release_pos_draft', args)
);

export const ecommerceOrderServiceInternals = Object.freeze({
  buildAuthArgs,
  callReadRpcWithRetry,
  isTransientNetworkError,
  setReadRpcRetryWaitForTests: (wait) => {
    waitForReadRpcRetry = typeof wait === 'function'
      ? wait
      : (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs));
  },
  normalizeOrderSummary,
  normalizeDetail,
  normalizeStockReservation,
  normalizeFinancialStatus,
  normalizeFulfillment,
  normalizeCounts,
  normalizePagination
});


// Only the authenticated preparation endpoint may return a protected claim.
// Never treat a missing/failed response as authorization to use legacy.
export async function prepareEcommerceCloudAuthority({
  licenseDetails, orderId, mode = 'initial', expectedGeneration = null, isRequestCurrent = null
} = {}) {
  if (!orderId) return normalizeFailure({ code: ECOMMERCE_ORDER_NOT_FOUND });
  if (!['initial', 'successor'].includes(mode)
    || (mode === 'initial' && expectedGeneration !== null)
    || (mode === 'successor' && !expectedGeneration)) {
    return normalizeFailure({ code: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' });
  }
  try {
    const authArgs = await buildAuthArgs(licenseDetails);
    const payload = await callRpc('ecommerce_prepare_pos_cloud_authority_v2', {
      ...authArgs, p_order_id: orderId, p_mode: mode, p_expected_generation: expectedGeneration
    }, { isRequestCurrent });
    if (payload.success === false) return payload;
    const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
    const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
    const absent = value => value === null || value === undefined;
    const predecessorGeneration = payload.predecessorGeneration || null;
    const predecessorTerminalResolution = payload.predecessorTerminalResolution || null;
    if (payload.success !== true || payload.state !== 'cloud_preparing'
      || payload.orderId !== orderId || payload.draftId !== `ecom-${orderId}`
      || !uuid(payload.generation) || !uuid(payload.attemptId) || !uuid(payload.claimToken)
      || !uuid(payload.deviceRef) || !payload.actorKey
      || (predecessorGeneration && (!uuid(predecessorGeneration) || !uuid(payload.predecessorAttemptId)
        || predecessorTerminalResolution?.generation !== predecessorGeneration
        || predecessorTerminalResolution?.attemptId !== payload.predecessorAttemptId
        || !['cloud_closed_before_binding','cloud_closed_without_dispatch'].includes(predecessorTerminalResolution?.kind)
        || !Number.isFinite(Date.parse(predecessorTerminalResolution?.closedAt || ''))
        || (predecessorTerminalResolution.kind === 'cloud_closed_before_binding'
          && (!absent(payload.predecessorFinancialKey) || !absent(payload.predecessorRequestHash)
            || !absent(payload.predecessorRequestDigest)))
        || (predecessorTerminalResolution.kind === 'cloud_closed_without_dispatch'
          && (payload.predecessorFinancialKey !== `ecommerce:${orderId}:${predecessorGeneration}`
            || predecessorTerminalResolution.financialKey !== payload.predecessorFinancialKey
            || predecessorTerminalResolution.requestHash !== payload.predecessorRequestHash
            || predecessorTerminalResolution.saleId !== payload.draftId
            || !/^sha256:[0-9a-f]{64}$/.test(payload.predecessorRequestHash || '')
            || !digest(payload.predecessorRequestDigest)))))) {
      return normalizeFailure({ code: 'INVALID_RPC_RESPONSE' });
    }
    return { success: true, generation: payload.generation, attemptId: payload.attemptId,
      claimToken: payload.claimToken, actorKey: payload.actorKey, authorityDeviceRef: payload.deviceRef,
      predecessorGeneration, predecessorAttemptId: payload.predecessorAttemptId || null,
      predecessorFinancialKey: payload.predecessorFinancialKey || null,
      predecessorRequestHash: payload.predecessorRequestHash || null,
      predecessorRequestDigest: payload.predecessorRequestDigest || null,
      predecessorTerminalResolution };
  } catch (error) {
    const code = error?.code || error?.message || ECOMMERCE_ORDER_ACTION_FAILED;
    return { success: false, code, message: getEcommerceOrderErrorMessage(error) };
  }
}

// Read-only server decision for new preparations. Only the same authenticated
// actor and device can receive a claim token, and only while recovering the
// exact active generation. The inbox snapshot remains token-free.
export async function getEcommerceCloudPreparationState({
  licenseDetails, orderId, isRequestCurrent = null
} = {}) {
  if (!orderId) return normalizeFailure({ code: ECOMMERCE_ORDER_NOT_FOUND });
  try {
    const authArgs = await buildAuthArgs(licenseDetails);
    const payload = await callReadRpcWithRetry('ecommerce_get_pos_cloud_preparation_v2', {
      ...authArgs, p_order_id: orderId
    }, isRequestCurrent);
    if (payload.success === false) return payload;
    const uuid = value => typeof value === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
    const validDecision = ['recover_same_attempt', 'initial', 'successor', 'blocked'].includes(payload.decision);
    if (payload.success !== true || Number(payload.contractVersion) !== 3
      || payload.orderId !== orderId || !validDecision || typeof payload.state !== 'string') {
      return normalizeFailure({ code: 'INVALID_RPC_RESPONSE' });
    }
    if (payload.decision === 'recover_same_attempt'
      && (!uuid(payload.generation) || !uuid(payload.attemptId) || !uuid(payload.claimToken)
        || !uuid(payload.deviceRef) || !payload.actorKey || payload.draftId !== `ecom-${orderId}`
        || payload.reservedSaleId !== payload.draftId || payload.conversionKey !== `ecommerce:${orderId}`
        || payload.preparationEligible !== true || payload.state !== 'cloud_preparing')) {
      return normalizeFailure({ code: 'INVALID_RPC_RESPONSE' });
    }
    if (payload.decision === 'initial' && (payload.initialEligible !== true || payload.state !== 'none')) {
      return normalizeFailure({ code: 'INVALID_RPC_RESPONSE' });
    }
    if (payload.decision === 'successor'
      && (!uuid(payload.generation) || !uuid(payload.attemptId) || !uuid(payload.deviceRef)
        || !payload.actorKey || payload.successorEligible !== true
        || !['cloud_closed_before_binding', 'cloud_closed_without_dispatch'].includes(payload.state))) {
      return normalizeFailure({ code: 'INVALID_RPC_RESPONSE' });
    }
    return {
      success: true,
      contractVersion: 3,
      orderId: payload.orderId,
      decision: payload.decision,
      state: payload.state,
      generation: payload.generation || null,
      attemptId: payload.attemptId || null,
      claimToken: payload.decision === 'recover_same_attempt' ? payload.claimToken : null,
      actorKey: payload.actorKey || null,
      // `deviceRef` is the UUID resolved by Supabase, not the local browser
      // fingerprint held by ActorRuntime. Keep the authority domain explicit.
      authorityDeviceRef: payload.deviceRef || null,
      draftId: payload.draftId || null,
      orderStatus: payload.orderStatus || null,
      draftStatus: payload.draftStatus || null,
      conversionStatus: payload.conversionStatus || null,
      reservedSaleId: payload.reservedSaleId || null,
      conversionKey: payload.conversionKey || null,
      convertedSaleId: payload.convertedSaleId || null,
      preparationEligible: payload.preparationEligible === true,
      initialEligible: payload.initialEligible === true,
      successorEligible: payload.successorEligible === true,
      predecessorGeneration: payload.predecessorGeneration || null,
      predecessorAttemptId: payload.predecessorAttemptId || null,
      predecessorFinancialKey: payload.predecessorFinancialKey || null,
      predecessorRequestHash: payload.predecessorRequestHash || null,
      predecessorRequestDigest: payload.predecessorRequestDigest || null,
      predecessorTerminalResolution: payload.predecessorTerminalResolution || null,
      terminalResolution: payload.terminalResolution || null
    };
  } catch (error) {
    const code = error?.code || error?.message || ECOMMERCE_ORDER_ACTION_FAILED;
    return { success: false, code, message: getEcommerceOrderErrorMessage(error) };
  }
}

// Read the current generation only when the caller already holds its exact
// generation and claim token. The legacy order snapshot intentionally hides
// both values for Cloud preparations, so it cannot authorize recovery by itself.
export async function getEcommerceCloudAuthority({ licenseDetails, orderId, generation, claimToken } = {}) {
  if (!orderId || !generation || !claimToken) return normalizeFailure({ code: 'INVALID_RPC_RESPONSE' });
  try {
    const authArgs = await buildAuthArgs(licenseDetails);
    const payload = await callReadRpcWithRetry('ecommerce_get_pos_cloud_authority_v1', {
      ...authArgs,
      p_order_id: orderId,
      p_generation: generation,
      p_claim_token: claimToken
    });
    if (payload.success === false) return payload;
    if (payload.success !== true || Number(payload.contractVersion) !== 2
      || payload.orderId !== orderId || payload.generation !== generation
      || !payload.actorKey || !payload.deviceRef || typeof payload.state !== 'string') {
      return normalizeFailure({ code: 'INVALID_RPC_RESPONSE' });
    }
    return {
      success: true,
      contractVersion: 2,
      orderId: payload.orderId,
      generation: payload.generation,
      state: payload.state,
      actorKey: payload.actorKey,
      deviceRef: payload.deviceRef,
      orderStatus: payload.orderStatus || null,
      draftStatus: payload.draftStatus || null,
      draftId: payload.draftId || null,
      conversionStatus: payload.conversionStatus || null,
      attemptId: payload.attemptId || null,
      reservedSaleId: payload.reservedSaleId || null,
      conversionKey: payload.conversionKey || null,
      convertedSaleId: payload.convertedSaleId || null,
      financialKey: payload.financialKey || null,
      requestHash: payload.requestHash || null,
      operationType: payload.operationType || null,
      preparationEligible: payload.preparationEligible === true,
      successorEligible: payload.successorEligible === true
    };
  } catch (error) {
    const code = error?.code || error?.message || ECOMMERCE_ORDER_ACTION_FAILED;
    return { success: false, code, message: getEcommerceOrderErrorMessage(error) };
  }
}
