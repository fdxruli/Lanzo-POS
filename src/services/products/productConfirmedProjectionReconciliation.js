import {
  getLicenseKeyFromDetails,
  OUTBOX_STATUS,
  POS_SYNC_STORES,
  SYNC_ENTITY_TYPES
} from '../sync/syncConstants';
import { db, STORES } from '../db/dexie';
import { PRODUCT_SYNC_STATUS } from './productConstants';
import { createProductCatalogSyncError } from './productCatalogSyncDiagnostics';
import {
  assertProductInventoryMutationCurrent,
  assertProductInventoryOperationActorCurrent,
  captureProductInventoryMutation,
  PRODUCT_INVENTORY_DATA_AUTHORITY
} from '../auth/productInventoryAuthority';
import { productLocalRepository } from './productLocalRepository';
import { productCloudRepository } from './productCloudRepository';
import { readProductCatalog } from './productCatalogReader';
import { syncOutboxService } from '../sync/syncOutboxService';
import { useAppStore } from '../../store/useAppStore';

const errorWithCode = (code, entityId = null) => Object.assign(new Error(code), { code, entityId });
const outboxIdentity = (operation) => new Set([operation?.id, operation?.idempotencyKey].filter(Boolean));
const pendingIdentityMatches = (record, operation) => {
  if (!record) return true;
  const identities = outboxIdentity(operation);
  const localIds = [record?.pendingOperationId, record?.localMutationId].filter(Boolean);
  return localIds.every((id) => identities.has(id))
    && (localIds.length > 0 || record?.syncStatus === 'synced');
};
const entityProjection = (catalog, entityType, entityId) => {
  const rowsByType = {
    [SYNC_ENTITY_TYPES.CATEGORY]: catalog?.categories,
    [SYNC_ENTITY_TYPES.ACTIVE_INGREDIENT]: catalog?.active_ingredients,
    [SYNC_ENTITY_TYPES.LABORATORY]: catalog?.laboratories,
    [SYNC_ENTITY_TYPES.PRODUCT]: catalog?.products,
    [SYNC_ENTITY_TYPES.PRODUCT_BATCH]: catalog?.batches
  };
  return rowsByType[entityType]?.find((row) => row?.id === entityId) || null;
};
const receiptProjection = (receipt, entityType) => ({
  [SYNC_ENTITY_TYPES.CATEGORY]: receipt?.category,
  [SYNC_ENTITY_TYPES.ACTIVE_INGREDIENT]: receipt?.active_ingredient,
  [SYNC_ENTITY_TYPES.LABORATORY]: receipt?.laboratory,
  [SYNC_ENTITY_TYPES.PRODUCT]: receipt?.product,
  [SYNC_ENTITY_TYPES.PRODUCT_BATCH]: receipt?.batch
}[entityType] || null);
const hasVerifiedCloudReceipt = (operation) => {
  const key = operation?.idempotencyKey || operation?.id;
  const receipt = operation?.result;
  if (!key || operation?.status !== OUTBOX_STATUS.SYNCED || operation.remoteConfirmed !== true
    || operation.localReconciliationPending !== true || receipt?.success !== true
    || (receipt.idempotency_key ?? receipt.idempotencyKey) !== key) return false;
  const projection = receiptProjection(receipt, operation.entityType);
  return !projection || projection.id === operation.entityId;
};
const projectionVersion = (record) => {
  const value = Number(record?.serverVersion ?? record?.server_version);
  return Number.isFinite(value) && value > 0 ? value : null;
};
const catalogVersion = (record) => {
  const value = Number(record?.server_version ?? record?.serverVersion);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
};
const nowIso = () => new Date().toISOString();

export const commitConfirmedInventoryReceiptProjection = async ({
  acknowledgedInventoryEntry, response, projectionOutcomes
} = {}) => {
  const { id, licenseKey, entityId, idempotencyKey, productId, batchId, result } = acknowledgedInventoryEntry || {};
  const responseProducts = [...(response.products || []), ...(response.product ? [response.product] : [])];
  const responseBatches = [...(response.batches || []), ...(response.batch ? [response.batch] : [])];
  const eventId = `inventory-entry:${idempotencyKey}`;
  const outbox = id ? await db.table(POS_SYNC_STORES.OUTBOX).get(id) : null;
  const event = await db.table(STORES.INVENTORY_EVENTS).get(eventId);
  const receipt = outbox?.result || null;
  const movement = receipt?.inventory_movement || receipt?.movement;
  if (!id || !licenseKey || !entityId || !idempotencyKey || !productId || !outbox
    || outbox.licenseKey !== licenseKey || outbox.entityType !== SYNC_ENTITY_TYPES.INVENTORY_ENTRY
    || outbox.entityId !== entityId || outbox.idempotencyKey !== idempotencyKey
    || outbox.status !== OUTBOX_STATUS.SYNCED || outbox.remoteConfirmed !== true
    || outbox.localReconciliationPending !== true || outbox.result?.success !== true
    || (outbox.result.idempotency_key ?? outbox.result.idempotencyKey) !== idempotencyKey
    || !result || JSON.stringify(result) !== JSON.stringify(receipt) || receipt.success !== true
    || (receipt.idempotency_key ?? receipt.idempotencyKey) !== idempotencyKey || !movement?.id
    || (receipt.receipt_outcome && receipt.receipt_outcome !== 'confirmed') || receipt.product?.id !== productId
    || !responseProducts.some((record) => record?.id === productId)
    || (batchId && (receipt.batch?.id !== batchId
      || (receipt.batch.product_id ?? receipt.batch.productId) !== productId
      || !responseBatches.some((record) => record?.id === batchId)))
    || !event || event.id !== eventId || event.operationId !== idempotencyKey
    || event.productId !== productId || (batchId && event.batchId !== batchId)
    || event.syncDisposition !== 'cloud_authoritative' || event.synced === true) {
    throw createProductCatalogSyncError('El recibo de inventario confirmado no coincide con la operación y el evento locales.', {
      code: 'INVENTORY_RECEIPT_RECONCILIATION_IDENTITY_INVALID', phase: 'inventory_receipt_reconciliation'
    });
  }

  const statusFor = (entityType, recordId) => projectionOutcomes.find((entry) => (
    entry.entityType === entityType && entry.entityId === recordId
  ))?.status || 'missing';
  const productStatus = statusFor(SYNC_ENTITY_TYPES.PRODUCT, productId);
  const batchStatus = batchId ? statusFor(SYNC_ENTITY_TYPES.PRODUCT_BATCH, batchId) : 'applied';
  const snapshots = [
    [SYNC_ENTITY_TYPES.PRODUCT, productId,
      response.product || responseProducts.find((record) => record?.id === productId), productStatus],
    ...(batchId ? [[SYNC_ENTITY_TYPES.PRODUCT_BATCH, batchId,
      response.batch || responseBatches.find((record) => record?.id === batchId), batchStatus]] : [])
  ];
  for (const [entityType, recordId, incoming, status] of snapshots) {
    if (status === 'applied') continue;
    const store = entityType === SYNC_ENTITY_TYPES.PRODUCT ? STORES.MENU : STORES.PRODUCT_BATCHES;
    const local = await db.table(store).get(recordId);
    const incomingVersion = catalogVersion(incoming);
    const localVersion = catalogVersion(local);
    const newerCloudProjectionAlreadyApplied = status === 'stale_discarded'
      && local?.syncStatus === PRODUCT_SYNC_STATUS.SYNCED
      && !local.pendingOperationId && !local.localMutationId && !local.deletionPending
      && incomingVersion !== null && localVersion !== null && localVersion > incomingVersion;
    if (!newerCloudProjectionAlreadyApplied) {
      throw createProductCatalogSyncError('El recibo se conserva hasta aplicar conjuntamente producto y lote.', {
        code: 'INVENTORY_RECEIPT_PROJECTION_RECONCILIATION_PENDING', phase: 'inventory_receipt_reconciliation'
      });
    }
  }

  const projectionStatus = productStatus === 'stale_discarded' || batchStatus === 'stale_discarded'
    ? 'stale_discarded' : 'applied';
  await db.table(STORES.INVENTORY_EVENTS).update(eventId, {
    synced: true, syncedAt: nowIso(), cloudResult: receipt, cloudConfirmed: true,
    localReconciliationPending: false, reconciliationUpdatedAt: nowIso()
  });
  await db.table(POS_SYNC_STORES.OUTBOX).update(id, {
    status: OUTBOX_STATUS.SYNCED, result: receipt, remoteConfirmed: true,
    localReconciliationPending: false, localProjectionStatus: projectionStatus,
    lastError: null, updatedAt: nowIso(), syncedAt: nowIso()
  });
  return {
    remoteConfirmed: true, entityType: SYNC_ENTITY_TYPES.INVENTORY_ENTRY, entityId,
    projectionStatus, localReconciliationPending: false
  };
};

export const productConfirmedProjectionReconciliation = {
  async reconcileConfirmedOutboxProjection({
    licenseKey, operation, cloudCatalog, actorHandle = null, assertContextCurrent = null
  } = {}) {
    const key = operation?.idempotencyKey || operation?.id;
    const authorityHandle = actorHandle?.dataAuthorityMode
      ? actorHandle : captureProductInventoryMutation({});
    const assertCurrent = async () => {
      await assertContextCurrent?.();
      actorHandle?.assertCurrent?.();
      if (!licenseKey || operation?.licenseKey !== licenseKey
        || getLicenseKeyFromDetails(useAppStore.getState()?.licenseDetails) !== licenseKey) {
        throw errorWithCode('PRODUCT_CLOUD_AUTHORITY_UNAVAILABLE');
      }
      assertProductInventoryMutationCurrent(authorityHandle);
      if (authorityHandle.dataAuthorityMode !== PRODUCT_INVENTORY_DATA_AUTHORITY.CLOUD
        || authorityHandle.dataAuthorityLicenseKey !== licenseKey) {
        throw errorWithCode('PRODUCT_CLOUD_AUTHORITY_UNAVAILABLE');
      }
    };
    await assertCurrent();
    if (!hasVerifiedCloudReceipt(operation) || !operation.entityId || !operation.entityType) {
      return { status: 'pending', reason: 'receipt_unverified' };
    }
    if (operation.actorSensitivity === 'actor_bound') {
      assertProductInventoryOperationActorCurrent(operation);
    }

    const identitySet = outboxIdentity(operation);
    let current = null;
    if (operation.entityType === SYNC_ENTITY_TYPES.INVENTORY_ENTRY) {
      current = await productLocalRepository.getInventoryEventForOperation(key);
      const entry = operation.payload?.entry || operation.payload?.inventoryEntry || {};
      const productId = entry.productId || entry.product_id || operation.entityId;
      const batchId = entry.batchId || entry.batch_id || entry.variantBatchId || null;
      if (!current || current.operationId !== key || current.productId !== productId
        || (batchId && current.batchId !== batchId) || current.syncDisposition !== 'cloud_authoritative'
        || current.synced === true || current.pendingOperationId && !identitySet.has(current.pendingOperationId)) {
        return { status: 'pending', reason: 'inventory_event_identity_mismatch' };
      }
    } else {
      current = await productLocalRepository.getCatalogRecordForSync(operation.entityType, operation.entityId);
      if (!pendingIdentityMatches(current, operation)) {
        return { status: 'pending', reason: 'newer_local_operation' };
      }
    }
    await assertCurrent();

    if (operation.entityType === SYNC_ENTITY_TYPES.INVENTORY_ENTRY) {
      const entry = operation.payload?.entry || operation.payload?.inventoryEntry || {};
      const productId = entry.productId || entry.product_id || operation.entityId;
      const batchId = entry.batchId || entry.batch_id || entry.variantBatchId || null;
      const result = operation.result;
      const receiptBatch = result?.batch;
      if (!result?.inventory_movement?.id && !result?.movement?.id) {
        return { status: 'pending', reason: 'inventory_receipt_incomplete' };
      }
      if (result?.product?.id !== productId || (batchId && (
        receiptBatch?.id !== batchId || (receiptBatch.product_id ?? receiptBatch.productId) !== productId
      )) || (result?.receipt_outcome && result.receipt_outcome !== 'confirmed')) {
        return { status: 'pending', reason: 'inventory_receipt_identity_mismatch' };
      }
      const cloudProduct = entityProjection(cloudCatalog, SYNC_ENTITY_TYPES.PRODUCT, productId);
      const cloudBatch = batchId ? entityProjection(cloudCatalog, SYNC_ENTITY_TYPES.PRODUCT_BATCH, batchId) : null;
      if (!cloudProduct || (batchId && !cloudBatch)) {
        return { status: 'pending', reason: 'inventory_projection_missing' };
      }
      for (const [receiptRecord, currentRecord] of [[result.product, cloudProduct], ...(batchId ? [[receiptBatch, cloudBatch]] : [])]) {
        const receiptVersion = projectionVersion(receiptRecord);
        const cloudVersion = projectionVersion(currentRecord);
        if (receiptVersion !== null && (cloudVersion === null || cloudVersion < receiptVersion)) {
          return { status: 'pending', reason: 'inventory_projection_older_than_receipt' };
        }
      }
      await assertCurrent();
      let applied;
      try {
        applied = await productLocalRepository.applyCloudCatalog({
          product: cloudProduct,
          ...(cloudBatch ? { batch: cloudBatch } : {})
        }, {
          requireInventoryProjection: true,
          requiredInventoryProductId: productId,
          ...(batchId ? { requiredInventoryBatchId: batchId } : {}),
          requiredInventoryBatch: Boolean(batchId),
          protectLocalChanges: true,
          actorHandle,
          beforeWrite: assertCurrent,
          acknowledgedInventoryEntry: {
            id: operation.id,
            licenseKey,
            entityId: operation.entityId,
            idempotencyKey: key,
            productId,
            batchId,
            result
          }
        });
      } catch (error) {
        if (error?.code === 'INVENTORY_RECEIPT_PROJECTION_RECONCILIATION_PENDING'
          || error?.code === 'PHARMACY_INVENTORY_REVIEW_REQUIRED') {
          return { status: 'pending', reason: error.code };
        }
        throw error;
      }
      await assertCurrent();
      return applied.inventoryAcknowledgement?.localReconciliationPending === false
        ? { status: 'resolved', projectionStatus: applied.inventoryAcknowledgement.projectionStatus }
        : { status: 'pending', reason: 'inventory_projection_not_applied' };
    }

    const cloudRecord = entityProjection(cloudCatalog, operation.entityType, operation.entityId);
    if (!cloudRecord) return { status: 'pending', reason: 'cloud_projection_missing' };
    const originalProjection = receiptProjection(operation.result, operation.entityType);
    const receiptVersion = projectionVersion(originalProjection);
    const cloudVersion = projectionVersion(cloudRecord);
    const expectedVersion = Number(operation.payload?.expectedVersion ?? operation.payload?.expected_version);
    const minimumVersion = receiptVersion ?? (Number.isFinite(expectedVersion) && expectedVersion > 0
      ? expectedVersion + 1 : 1);
    if (cloudVersion === null || cloudVersion < minimumVersion) {
      return { status: 'pending', reason: 'cloud_projection_older_than_receipt' };
    }

    const responseKey = {
      [SYNC_ENTITY_TYPES.CATEGORY]: 'category',
      [SYNC_ENTITY_TYPES.ACTIVE_INGREDIENT]: 'active_ingredient',
      [SYNC_ENTITY_TYPES.LABORATORY]: 'laboratory',
      [SYNC_ENTITY_TYPES.PRODUCT]: 'product',
      [SYNC_ENTITY_TYPES.PRODUCT_BATCH]: 'batch'
    }[operation.entityType];
    if (!responseKey) return { status: 'pending', reason: 'entity_type_unsupported' };
    await assertCurrent();
    const applied = await productLocalRepository.applyCloudCatalog({ [responseKey]: cloudRecord }, {
      protectLocalChanges: true,
      actorHandle,
      acknowledgedMutationId: key,
      acknowledgedOutbox: {
        id: operation.id,
        licenseKey,
        entityType: operation.entityType,
        entityId: operation.entityId,
        idempotencyKey: key,
        result: operation.result
      },
      beforeWrite: assertCurrent
    });
    await assertCurrent();
    return applied.acknowledgement?.localReconciliationPending === false
      ? { status: 'resolved', projectionStatus: applied.acknowledgement.projectionStatus }
      : { status: 'pending', reason: applied.acknowledgement?.projectionStatus || 'projection_not_applied' };
  },

  async reconcileConfirmedOutboxProjections({
    licenseKey, actorHandle = null, assertContextCurrent = null,
    entityType = null, entityId = null
  } = {}) {
    const authorityHandle = actorHandle?.dataAuthorityMode
      ? actorHandle : captureProductInventoryMutation({});
    const assertCurrent = async () => {
      await assertContextCurrent?.();
      actorHandle?.assertCurrent?.();
      if (!licenseKey || getLicenseKeyFromDetails(useAppStore.getState()?.licenseDetails) !== licenseKey) {
        throw errorWithCode('PRODUCT_CLOUD_AUTHORITY_UNAVAILABLE');
      }
      assertProductInventoryMutationCurrent(authorityHandle);
      if (authorityHandle.dataAuthorityMode !== PRODUCT_INVENTORY_DATA_AUTHORITY.CLOUD
        || authorityHandle.dataAuthorityLicenseKey !== licenseKey) {
        throw errorWithCode('PRODUCT_CLOUD_AUTHORITY_UNAVAILABLE');
      }
    };
    await assertCurrent();
    const operations = await syncOutboxService.listConfirmedLocalReconciliationOperations({ licenseKey });
    const selected = operations.filter((operation) => (!entityType || operation.entityType === entityType)
      && (!entityId || operation.entityId === entityId));
    let pending = 0;
    const eligible = [];
    for (const operation of selected) {
      if (operation.licenseKey !== licenseKey || !hasVerifiedCloudReceipt(operation)) {
        pending += 1;
        continue;
      }
      if (operation.actorSensitivity === 'actor_bound') {
        assertProductInventoryOperationActorCurrent(operation);
      }
      const current = operation.entityType === SYNC_ENTITY_TYPES.INVENTORY_ENTRY
        ? await productLocalRepository.getInventoryEventForOperation(operation.idempotencyKey || operation.id)
        : await productLocalRepository.getCatalogRecordForSync(operation.entityType, operation.entityId);
      const identityMatches = operation.entityType === SYNC_ENTITY_TYPES.INVENTORY_ENTRY
        ? Boolean(current && current.operationId === (operation.idempotencyKey || operation.id)
          && current.syncDisposition === 'cloud_authoritative' && current.synced !== true)
        : pendingIdentityMatches(current, operation);
      if (!identityMatches) {
        pending += 1;
        continue;
      }
      eligible.push(operation);
    }
    if (!eligible.length) return { success: pending === 0, checked: selected.length, reconciled: 0, pending };

    const catalog = await readProductCatalog({
      cloudRepository: productCloudRepository,
      licenseKey,
      actorHandle,
      assertContextCurrent: assertCurrent,
      categoriesOnly: eligible.every((operation) => operation.entityType === SYNC_ENTITY_TYPES.CATEGORY)
    });
    await assertCurrent();
    let reconciled = 0;
    for (const operation of eligible) {
      const result = await this.reconcileConfirmedOutboxProjection({
        licenseKey, operation, cloudCatalog: catalog, actorHandle, assertContextCurrent: assertCurrent
      });
      if (result.status === 'resolved') reconciled += 1;
      else pending += 1;
    }
    return { success: pending === 0, checked: selected.length, reconciled, pending };
  },
};
