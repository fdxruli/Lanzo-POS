import { supabaseClient } from '../supabase';
import { invalidateCloudCacheAfterCatalogMutation } from '../cloud';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import { buildPosSyncAuthContext } from '../sync/posSyncClient';
import {
  assertProductInventoryMutationCurrent,
  captureProductInventoryMutation,
  hasInitialProductStock,
  PRODUCT_INVENTORY_DATA_AUTHORITY
} from '../auth/productInventoryAuthority';
import { classifyActorAuthorityError } from '../auth/actorAuthorityErrors';
import { SYNC_LIMITS } from '../sync/syncConstants';
import {
  callCloudSnapshotRpc,
  CLOUD_PHARMACY_ACTIVE_INGREDIENT_CAPABILITY,
  CLOUD_PHARMACY_LABORATORY_CAPABILITY,
  negotiateCloudSnapshotContract,
  requireCloudSnapshotContract
} from '../sync/cloudSyncProtocolV2';
import { normalizeNameKey } from './productMapper';
import { normalizeLaboratoryNameKey } from '../pharmacy/laboratoryCatalog';
import { extractCalendarDate } from '../../utils/dateUtils';

const parseRpcPayload = (data) => {
  if (typeof data === 'string') return JSON.parse(data);
  return data || {};
};

const nowIso = () => new Date().toISOString();

const assertSupabase = () => {
  if (!supabaseClient) {
    throw new Error('SUPABASE_NOT_CONFIGURED');
  }
};

const normalizeLimit = (limit = SYNC_LIMITS.DEFAULT_PULL_LIMIT) => Math.min(
  Math.max(Number(limit) || SYNC_LIMITS.DEFAULT_PULL_LIMIT, 1),
  SYNC_LIMITS.MAX_PULL_LIMIT
);

const pharmacyExpiryTimestamp = (value) => {
  if (!value) return null;
  const calendarDate = String(value).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(calendarDate)) return value;
  return `${calendarDate}T00:00:00.000Z`;
};

const buildBaseRpcArgs = async (licenseKey) => {
  const context = await buildPosSyncAuthContext({ licenseKey });

  if (!context.licenseKey || !context.deviceFingerprint || !context.securityToken) {
    throw new Error('POS_SYNC_AUTH_CONTEXT_INCOMPLETE');
  }

  return {
    p_license_key: context.licenseKey,
    p_device_fingerprint: context.deviceFingerprint,
    p_security_token: context.securityToken,
    p_staff_session_token: context.staffSessionToken || null
  };
};

const callRpc = async (name, args) => {
  assertSupabase();
  const { data, error } = await supabaseClient.rpc(name, args);
  if (error) throw error;
  return parseRpcPayload(data);
};

const assertCloudMutationAuthority = (handle, licenseKey, requirements) => {
  if (handle?.dataAuthorityMode !== PRODUCT_INVENTORY_DATA_AUTHORITY.CLOUD
    || !licenseKey
    || handle.dataAuthorityLicenseKey !== licenseKey) {
    const error = new Error('La mutación Cloud no corresponde a la autoridad y licencia capturadas.');
    error.code = 'PRODUCT_CLOUD_AUTHORITY_REQUIRED';
    throw error;
  }
  assertProductInventoryMutationCurrent(handle, requirements);
};

// IMPORTANTE: las mutaciones/migraciones de catálogo son críticas y NO deben pasar por CloudRequestManager.
const getMutationRequirementsForRpc = (rpcName, args = {}) => {
  if (rpcName === 'pos_upsert_category' || rpcName === 'pos_delete_category' || rpcName === 'pos_toggle_product_status'
    || rpcName === 'pos_upsert_active_ingredient_v1' || rpcName === 'pos_upsert_laboratory_v1') {
    return { products: true };
  }
  if (rpcName === 'pos_upsert_product') {
    return { products: true, inventory: Array.isArray(args.p_initial_batches) && args.p_initial_batches.length > 0 };
  }
  if (rpcName === 'pos_delete_product') return { products: true, inventory: true };
  if (
    rpcName === 'pos_upsert_product_batch'
    || rpcName === 'pos_update_product_batch_expiration'
    || rpcName === 'pos_delete_product_batch'
    || rpcName === 'pos_add_inventory_entry'
    || rpcName === 'pos_receive_pharmacy_inventory_v1'
    || rpcName === 'pos_verify_legacy_pharmacy_receipt_v1'
  ) {
    return { inventory: true };
  }
  if (rpcName === 'pos_migrate_local_product_catalog') {
    return { products: true, inventory: (Array.isArray(args.p_batches) && args.p_batches.length > 0) || (Array.isArray(args.p_products) && args.p_products.some(hasInitialProductStock)) };
  }
  return {};
};

const callCatalogMutationRpc = async (rpcName, licenseKey, args, actorHandle = null, requirementsOverride = null, options = {}) => {
  const requirements = { ...getMutationRequirementsForRpc(rpcName, args), ...(requirementsOverride || {}) };
  const handle = actorHandle || captureProductInventoryMutation(requirements);
  if (args?.p_license_key !== licenseKey) {
    const error = new Error('El payload Cloud no corresponde a la licencia de la autoridad capturada.');
    error.code = 'PRODUCT_CLOUD_LICENSE_CONTEXT_MISMATCH';
    throw error;
  }
  assertCloudMutationAuthority(handle, licenseKey, requirements);
  const response = await callRpc(rpcName, args);
  try {
    assertCloudMutationAuthority(handle, licenseKey, requirements);
  } catch (error) {
    // The RPC has already returned a receipt. Preserve it only when its
    // idempotency identity matches the request; callers must not resubmit it.
    const authority = classifyActorAuthorityError(error);
    if (options.preserveConfirmedProductResponse === true
      && response?.success === true
      && args.p_idempotency_key
      && response.idempotency_key === args.p_idempotency_key
    ) {
      invalidateCloudCacheAfterCatalogMutation(licenseKey);
      return {
        ...response,
        clientLocalReconciliationPending: true,
        clientIdempotencyKey: args.p_idempotency_key,
        clientAuthorityErrorCode: authority?.code || error?.code || 'PRODUCT_CLOUD_AUTHORITY_CHANGED',
        clientAuthorityErrorKind: authority?.kind || 'authority_changed'
      };
    }
    throw error;
  }
  if (response?.success !== false) invalidateCloudCacheAfterCatalogMutation(licenseKey);
  return response;
};

export const productCloudRepository = {
  async inspectProductIdempotency({ licenseKey, productId, idempotencyKey, actorHandle = null }) {
    const handle = actorHandle || captureProductInventoryMutation({ products: true });
    assertProductInventoryMutationCurrent(handle, { products: true });
    const response = await callRpc('pos_inspect_product_idempotency_v1', {
      ...(await buildBaseRpcArgs(licenseKey)),
      p_product_id: productId,
      p_idempotency_key: idempotencyKey
    });
    assertProductInventoryMutationCurrent(handle, { products: true });
    return response;
  },

  async upsertActiveIngredient({ licenseKey, activeIngredient, expectedVersion = null, idempotencyKey, actorHandle = null }) {
    const contract = await this.negotiateSnapshotProtocol({ licenseKey, actorHandle });
    if (!contract?.capabilities?.includes(CLOUD_PHARMACY_ACTIVE_INGREDIENT_CAPABILITY)) {
      return {
        success: false,
        code: 'CLOUD_PHARMACY_ACTIVE_INGREDIENT_CAPABILITY_REQUIRED',
        message: 'El catálogo farmacéutico aún no está instalado en Cloud.'
      };
    }
    return callCatalogMutationRpc('pos_upsert_active_ingredient_v1', licenseKey, {
      ...(await buildBaseRpcArgs(licenseKey)),
      p_active_ingredient: {
        id: activeIngredient.id,
        name: activeIngredient.name,
        name_key: normalizeNameKey(activeIngredient.name),
        is_active: activeIngredient.isActive !== false,
        created_at: activeIngredient.createdAt || nowIso()
      },
      p_expected_version: expectedVersion,
      p_idempotency_key: idempotencyKey
    }, actorHandle);
  },

  async upsertLaboratory({ licenseKey, laboratory, expectedVersion = null, idempotencyKey, actorHandle = null }) {
    const contract = await this.negotiateSnapshotProtocol({ licenseKey, actorHandle });
    if (!contract?.capabilities?.includes(CLOUD_PHARMACY_LABORATORY_CAPABILITY)) {
      return { success: false, code: 'CLOUD_PHARMACY_LABORATORY_CAPABILITY_REQUIRED' };
    }
    return callCatalogMutationRpc('pos_upsert_laboratory_v1', licenseKey, {
      ...(await buildBaseRpcArgs(licenseKey)),
      p_laboratory: { id: laboratory.id, name: laboratory.name,
        name_key: normalizeLaboratoryNameKey(laboratory.name), is_active: laboratory.isActive !== false },
      p_expected_version: expectedVersion, p_idempotency_key: idempotencyKey
    }, actorHandle);
  },

  async upsertCategory({ licenseKey, category, expectedVersion = null, idempotencyKey, actorHandle = null }) {
    return callCatalogMutationRpc('pos_upsert_category', licenseKey, {
      ...(await buildBaseRpcArgs(licenseKey)),
      p_category: category,
      p_expected_version: expectedVersion,
      p_idempotency_key: idempotencyKey
    }, actorHandle);
  },

  async deleteCategory({ licenseKey, categoryId, expectedVersion = null, idempotencyKey, actorHandle = null }) {
    return callCatalogMutationRpc('pos_delete_category', licenseKey, {
      ...(await buildBaseRpcArgs(licenseKey)),
      p_category_id: categoryId,
      p_expected_version: expectedVersion,
      p_idempotency_key: idempotencyKey
    }, actorHandle);
  },

  async upsertProduct({ licenseKey, product, initialBatches = [], expectedVersion = null, idempotencyKey, actorHandle = null, isNewProduct = false }) {
    return callCatalogMutationRpc('pos_upsert_product', licenseKey, {
      ...(await buildBaseRpcArgs(licenseKey)),
      p_product: product,
      p_initial_batches: initialBatches,
      p_expected_version: expectedVersion,
      p_idempotency_key: idempotencyKey
    }, actorHandle, { inventory: (Array.isArray(initialBatches) && initialBatches.length > 0) || (isNewProduct && hasInitialProductStock(product)) }, {
      preserveConfirmedProductResponse: true
    });
  },

  async getLocalCatalogRecoveryContract({ licenseKey }) {
    return callRpc('pos_recover_local_product_group_v1', {
      ...(await buildBaseRpcArgs(licenseKey)),
      p_product: null,
      p_batches: [],
      p_idempotency_key: null
    });
  },

  async recoverLocalProductGroup({ licenseKey, product, batches, idempotencyKey, actorHandle = null }) {
    return callCatalogMutationRpc('pos_recover_local_product_group_v1', licenseKey, {
      ...(await buildBaseRpcArgs(licenseKey)),
      p_product: product,
      p_batches: batches,
      p_idempotency_key: idempotencyKey
    }, actorHandle, {
      products: true,
      inventory: batches.length > 0 || hasInitialProductStock(product)
    });
  },

  async deleteProduct({ licenseKey, productId, expectedVersion = null, idempotencyKey, actorHandle = null }) {
    return callCatalogMutationRpc('pos_delete_product', licenseKey, {
      ...(await buildBaseRpcArgs(licenseKey)),
      p_product_id: productId,
      p_expected_version: expectedVersion,
      p_idempotency_key: idempotencyKey
    }, actorHandle);
  },

  async toggleProductStatus({ licenseKey, productId, isActive, expectedVersion = null, idempotencyKey, actorHandle = null }) {
    return callCatalogMutationRpc('pos_toggle_product_status', licenseKey, {
      ...(await buildBaseRpcArgs(licenseKey)),
      p_product_id: productId,
      p_is_active: Boolean(isActive),
      p_expected_version: expectedVersion,
      p_idempotency_key: idempotencyKey
    }, actorHandle);
  },

  async upsertProductBatch({ licenseKey, batch, expectedVersion = null, idempotencyKey, actorHandle = null }) {
    return callCatalogMutationRpc('pos_upsert_product_batch', licenseKey, {
      ...(await buildBaseRpcArgs(licenseKey)),
      p_batch: batch,
      p_expected_version: expectedVersion,
      p_idempotency_key: idempotencyKey
    }, actorHandle);
  },

  async updateProductBatchExpiration({
    licenseKey, batchId, productId, datePatch, expectedVersion, idempotencyKey, actorHandle = null
  }) {
    return callCatalogMutationRpc('pos_update_product_batch_expiration', licenseKey, {
      ...(await buildBaseRpcArgs(licenseKey)),
      p_batch_id: batchId,
      p_product_id: productId,
      p_expiry_date: datePatch?.expiryDate ? extractCalendarDate(datePatch.expiryDate) : null,
      p_alert_target_date: datePatch?.alertTargetDate ? extractCalendarDate(datePatch.alertTargetDate) : null,
      p_expected_version: expectedVersion,
      p_idempotency_key: idempotencyKey
    }, actorHandle);
  },

  async deleteProductBatch({ licenseKey, batchId, expectedVersion = null, idempotencyKey, actorHandle = null }) {
    return callCatalogMutationRpc('pos_delete_product_batch', licenseKey, {
      ...(await buildBaseRpcArgs(licenseKey)),
      p_batch_id: batchId,
      p_expected_version: expectedVersion,
      p_idempotency_key: idempotencyKey
    }, actorHandle);
  },

  async addInventoryEntry({ licenseKey, entry, idempotencyKey, actorHandle = null, cloudPharmacyReceipt = false, verifyLegacyPharmacyReceipt = false }) {
    const rpc = verifyLegacyPharmacyReceipt ? 'pos_verify_legacy_pharmacy_receipt_v1'
      : cloudPharmacyReceipt ? 'pos_receive_pharmacy_inventory_v1' : 'pos_add_inventory_entry';
    return callCatalogMutationRpc(rpc, licenseKey, {
      ...(await buildBaseRpcArgs(licenseKey)),
      p_product_id: entry.productId,
      p_batch_id: entry.batchId || null,
      p_quantity: entry.quantity,
      p_input_unit: entry.inputUnit || null,
      p_base_quantity: entry.baseQuantity,
      p_base_unit: entry.baseUnit || null,
      p_unit_cost: entry.unitCost,
      p_supplier: entry.supplier || null,
      p_manufacturer_batch_id: entry.manufacturerBatchId || null,
      p_expiry_date: cloudPharmacyReceipt ? pharmacyExpiryTimestamp(entry.expiryDate) : (entry.expiryDate || null),
      p_occurred_at: entry.occurredAt || null,
      p_entry_kind: entry.entryKind || 'restock',
      p_metadata: entry.metadata || {},
      p_idempotency_key: idempotencyKey
    }, actorHandle, null, { preserveConfirmedProductResponse: true });
  },

  async pullCatalogSnapshot({
    licenseKey,
    limit = SYNC_LIMITS.DEFAULT_PULL_LIMIT,
    snapshotProtocol = null,
    snapshotReferenceChangeSeq = null,
    pageCursor = null,
    actorHandle = actorRuntimeController.capture()
  }) {
    actorHandle ||= actorRuntimeController.capture();
    actorHandle.assertCurrent();
    const protocol = requireCloudSnapshotContract(snapshotProtocol
      || await this.negotiateSnapshotProtocol({ licenseKey, actorHandle }));
    actorHandle.assertCurrent();
    const baseArgs = await buildBaseRpcArgs(licenseKey);
    actorHandle.assertCurrent();
    const rpcName = protocol.capabilities?.includes(CLOUD_PHARMACY_LABORATORY_CAPABILITY)
      ? 'pos_pull_product_catalog_snapshot_v4'
      : (protocol.capabilities?.includes(CLOUD_PHARMACY_ACTIVE_INGREDIENT_CAPABILITY)
        ? 'pos_pull_product_catalog_snapshot_v3'
        : 'pos_pull_product_catalog_snapshot_v2');
    return callCloudSnapshotRpc({
      client: supabaseClient,
      rpcName,
      family: 'product_catalog',
      authArgs: baseArgs,
      params: {
        p_limit: Math.min(normalizeLimit(limit), 500),
        p_snapshot_reference_change_seq: snapshotReferenceChangeSeq,
        p_page_cursor: pageCursor
      },
      snapshotContract: protocol,
      actorHandle
    });
  },

  async negotiateSnapshotProtocol({ licenseKey, actorHandle = null } = {}) {
    return negotiateCloudSnapshotContract({
      client: supabaseClient,
      authArgs: await buildBaseRpcArgs(licenseKey),
      actorHandle
    });
  },

  async pullCatalogChanges({ licenseKey, sinceChangeSeq = 0, limit = SYNC_LIMITS.DEFAULT_PULL_LIMIT, snapshotProtocol = null }) {
    const rpcName = snapshotProtocol?.capabilities?.includes(CLOUD_PHARMACY_LABORATORY_CAPABILITY)
      ? 'pos_pull_product_catalog_changes_v2' : 'pos_pull_product_catalog_changes';
    return callRpc(rpcName, {
      ...(await buildBaseRpcArgs(licenseKey)),
      p_since_change_seq: Math.max(Number(sinceChangeSeq) || 0, 0),
      p_limit: normalizeLimit(limit)
    });
  },

  async listPharmacyInventoryReceipts({ licenseKey, productId, limit = 20, beforeAt = null, beforeId = null }) {
    return callRpc('pos_list_pharmacy_inventory_receipts', {
      ...(await buildBaseRpcArgs(licenseKey)),
      p_product_id: productId,
      p_limit: Math.min(Math.max(Number(limit) || 20, 1), 50),
      p_before_at: beforeAt,
      p_before_id: beforeId
    });
  },

  async completePharmacyInventoryCutover({ licenseKey, batchRoot, actorHandle = null }) {
    return callCatalogMutationRpc('pos_complete_pharmacy_inventory_cutover', licenseKey, {
      ...(await buildBaseRpcArgs(licenseKey)),
      p_batch_root: batchRoot
    }, actorHandle, { products: true, inventory: true });
  },

  async migrateLocalCatalog({ licenseKey, categories = [], products = [], batches = [], batchId, actorHandle = null }) {
    return callCatalogMutationRpc('pos_migrate_local_product_catalog', licenseKey, {
      ...(await buildBaseRpcArgs(licenseKey)),
      p_categories: categories,
      p_products: products,
      p_batches: batches,
      p_batch_id: batchId
    }, actorHandle);
  }
};

export default productCloudRepository;
