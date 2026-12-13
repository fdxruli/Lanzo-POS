import { supabaseClient } from '../supabase';
import {
  CLOUD_REQUEST_COOLDOWN,
  CLOUD_REQUEST_TAGS,
  CLOUD_REQUEST_TTL,
  buildBaseRpcContextFromArgs,
  buildRpcRequestKey,
  cloudRequestManager,
  cloudRequestTags,
  invalidateCloudCacheAfterCatalogMutation
} from '../cloud';
import { buildPosSyncAuthContext } from '../sync/posSyncClient';
import { assertProductInventoryMutationCurrent, captureProductInventoryMutation } from '../auth/productInventoryAuthority';
import { getCloudExpirationReportRows } from '../expirationReport';

const parseRpcPayload = (data) => {
  if (typeof data === 'string') return JSON.parse(data);
  return data || {};
};

const assertSupabase = () => {
  if (!supabaseClient) throw new Error('SUPABASE_NOT_CONFIGURED');
};

const toSafeDaysAhead = (daysAhead = 45) => Math.min(
  Math.max(Number(daysAhead) || 45, 1),
  365
);

const toSafeHistoryLimit = (limit = 100) => Math.min(
  Math.max(Number(limit) || 100, 1),
  500
);

const normalizeDateParam = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
};

const normalizeWasteQuantity = (quantity) => {
  if (quantity === null || quantity === undefined || quantity === '') return null;
  const parsed = Number(quantity);
  if (!Number.isFinite(parsed) || parsed <= 0) return NaN;
  return parsed;
};

const normalizePositiveQuantity = (quantity, fallback = null) => {
  if (quantity === null || quantity === undefined || quantity === '') return fallback;
  const parsed = Number(quantity);
  if (!Number.isFinite(parsed) || parsed <= 0) return NaN;
  return parsed;
};

const buildBaseArgs = async (licenseKey) => {
  const context = await buildPosSyncAuthContext({ licenseKey });
  const deviceSecret = context?.['security' + 'Token'];

  if (!context?.licenseKey || !context?.deviceFingerprint || !deviceSecret) {
    throw new Error('POS_SYNC_AUTH_CONTEXT_INCOMPLETE');
  }

  return {
    p_license_key: context.licenseKey,
    p_device_fingerprint: context.deviceFingerprint,
    [`p_${'security'}_${'token'}`]: deviceSecret,
    p_staff_session_token: context.staffSessionToken || null
  };
};

const callRpc = async (rpcName, args) => {
  assertSupabase();
  const { data, error } = await supabaseClient.rpc(rpcName, args);
  if (error) throw error;
  return parseRpcPayload(data);
};

const callCatalogMutationRpc = async (rpcName, licenseKey, args) => {
  const actorHandle = captureProductInventoryMutation({ inventory: true });
  if (actorHandle.dataAuthorityMode !== 'cloud' || actorHandle.dataAuthorityLicenseKey !== licenseKey) {
    throw new Error('PRODUCT_INVENTORY_CLOUD_AUTHORITY_UNAVAILABLE');
  }
  assertProductInventoryMutationCurrent(actorHandle, { inventory: true });
  const response = await callRpc(rpcName, args);
  assertProductInventoryMutationCurrent(actorHandle, { inventory: true });
  if (response?.success !== false && response?.ok !== false) {
    invalidateCloudCacheAfterCatalogMutation(licenseKey);
  }
  return response;
};

export const registerCloudExpirationWaste = async ({
  licenseKey,
  batch,
  batchId = null,
  quantity = null,
  reason = 'caducidad',
  notes = '',
  idempotencyKey
}) => {
  const resolvedBatchId = batchId || batch?.batchId || batch?.batch_id || batch?.id;
  const normalizedQuantity = normalizeWasteQuantity(quantity);

  if (!resolvedBatchId) {
    return { success: false, code: 'BATCH_ID_REQUIRED', message: 'Selecciona un lote para registrar merma.' };
  }

  if (Number.isNaN(normalizedQuantity)) {
    return { success: false, code: 'INVALID_WASTE_QUANTITY', message: 'La cantidad de merma no es válida.' };
  }

  return callCatalogMutationRpc('pos_register_expiration_waste', licenseKey, {
    ...(await buildBaseArgs(licenseKey)),
    p_batch_id: resolvedBatchId,
    p_quantity: normalizedQuantity,
    p_reason: reason,
    p_notes: notes || null,
    p_idempotency_key: idempotencyKey
  });
};

export const createCloudBatchFromParentStock = async ({
  licenseKey,
  productId,
  expiryDate,
  quantity = null,
  notes = 'Regularización de inventario sin lote',
  idempotencyKey
}) => {
  const normalizedQuantity = normalizePositiveQuantity(quantity, null);

  if (!productId) {
    return { success: false, code: 'PRODUCT_ID_REQUIRED', message: 'Selecciona un producto para regularizar.' };
  }

  if (!expiryDate) {
    return { success: false, code: 'REGULARIZATION_EXPIRY_REQUIRED', message: 'Captura una fecha de caducidad o vida útil estimada para crear el lote.' };
  }

  if (Number.isNaN(normalizedQuantity)) {
    return { success: false, code: 'INVALID_REGULARIZATION_QUANTITY', message: 'La cantidad a regularizar no es válida.' };
  }

  return callCatalogMutationRpc('pos_create_product_batch_from_parent_stock', licenseKey, {
    ...(await buildBaseArgs(licenseKey)),
    p_product_id: productId,
    p_expiry_date: normalizeDateParam(expiryDate),
    p_quantity: normalizedQuantity,
    p_notes: notes || null,
    p_idempotency_key: idempotencyKey
  });
};

export const adjustCloudStockWithoutBatchToZero = async ({
  licenseKey,
  productId,
  reason = 'regularizacion_stock_sin_lote',
  notes = '',
  idempotencyKey
}) => {
  if (!productId) {
    return { success: false, code: 'PRODUCT_ID_REQUIRED', message: 'Selecciona un producto para ajustar.' };
  }

  return callCatalogMutationRpc('pos_adjust_product_stock_without_batch_zero', licenseKey, {
    ...(await buildBaseArgs(licenseKey)),
    p_product_id: productId,
    p_reason: reason,
    p_notes: notes || null,
    p_idempotency_key: idempotencyKey
  });
};

export const getCloudExpiringBatchesReport = async ({
  licenseKey,
  daysAhead = 45,
  includeInactive = false,
  force = false
}) => {
  const rpcName = 'pos_get_expiring_batches_report';
  const baseArgs = await buildBaseArgs(licenseKey);
  const params = {
    p_days_ahead: toSafeDaysAhead(daysAhead),
    p_include_inactive: Boolean(includeInactive)
  };

  return cloudRequestManager.request({
    rpcName,
    key: buildRpcRequestKey(rpcName, {
      ...buildBaseRpcContextFromArgs(licenseKey, baseArgs),
      params
    }),
    ttlMs: CLOUD_REQUEST_TTL.SHORT,
    cooldownMs: CLOUD_REQUEST_COOLDOWN.SHORT,
    force,
    tags: [
      CLOUD_REQUEST_TAGS.PRODUCTS,
      CLOUD_REQUEST_TAGS.REPORTS,
      cloudRequestTags.license(licenseKey),
      cloudRequestTags.rpc(rpcName)
    ],
    fn: async () => {
      const response = await callRpc(rpcName, {
        ...baseArgs,
        ...params
      });
      getCloudExpirationReportRows(response);
      return response;
    }
  });
};

export const getCloudExpirationWasteHistory = async ({
  licenseKey,
  dateFrom = null,
  dateTo = null,
  limit = 100,
  force = false
}) => {
  const rpcName = 'pos_get_expiration_waste_history';
  const baseArgs = await buildBaseArgs(licenseKey);
  const params = {
    p_date_from: normalizeDateParam(dateFrom),
    p_date_to: normalizeDateParam(dateTo),
    p_limit: toSafeHistoryLimit(limit)
  };

  return cloudRequestManager.request({
    rpcName,
    key: buildRpcRequestKey(rpcName, {
      ...buildBaseRpcContextFromArgs(licenseKey, baseArgs),
      params
    }),
    ttlMs: CLOUD_REQUEST_TTL.REPORTS,
    cooldownMs: CLOUD_REQUEST_COOLDOWN.REPORTS,
    force,
    tags: [
      CLOUD_REQUEST_TAGS.PRODUCTS,
      CLOUD_REQUEST_TAGS.REPORTS,
      cloudRequestTags.license(licenseKey),
      cloudRequestTags.rpc(rpcName)
    ],
    fn: () => callRpc(rpcName, {
      ...baseArgs,
      ...params
    })
  });
};

export const getCloudExpirationFefoRecommendations = async ({
  licenseKey,
  daysAhead = 30,
  limit = 100,
  force = false
}) => {
  const rpcName = 'pos_get_expiration_fefo_recommendations';
  const baseArgs = await buildBaseArgs(licenseKey);
  const params = {
    p_days_ahead: toSafeDaysAhead(daysAhead),
    p_limit: toSafeHistoryLimit(limit)
  };

  return cloudRequestManager.request({
    rpcName,
    key: buildRpcRequestKey(rpcName, {
      ...buildBaseRpcContextFromArgs(licenseKey, baseArgs),
      params
    }),
    ttlMs: CLOUD_REQUEST_TTL.REPORTS,
    cooldownMs: CLOUD_REQUEST_COOLDOWN.REPORTS,
    force,
    tags: [
      CLOUD_REQUEST_TAGS.PRODUCTS,
      CLOUD_REQUEST_TAGS.REPORTS,
      cloudRequestTags.license(licenseKey),
      cloudRequestTags.rpc(rpcName)
    ],
    fn: () => callRpc(rpcName, {
      ...baseArgs,
      ...params
    })
  });
};

export default {
  registerCloudExpirationWaste,
  createCloudBatchFromParentStock,
  adjustCloudStockWithoutBatchToZero,
  getCloudExpiringBatchesReport,
  getCloudExpirationWasteHistory,
  getCloudExpirationFefoRecommendations
};
