import Logger from '../Logger';
import { useAppStore } from '../../store/useAppStore';
import { posSyncOrchestrator } from '../sync/posSyncOrchestrator';
import { syncOutboxService } from '../sync/syncOutboxService';
import { syncMetaService } from '../sync/syncMetaService';
import {
  getLicenseKeyFromDetails,
  shouldDeferPosBootstrapStartHook,
  SYNC_ENTITY_TYPES,
  SYNC_LIMITS,
  SYNC_OPERATIONS
} from '../sync/syncConstants';
import { productCloudRepository } from './productCloudRepository';
import { productLocalRepository } from './productLocalRepository';
import {
  ensureCloudProductCategory,
  getProductCloudConfirmationError
} from './productCategoryCloudGate';
import { productMigrationService } from './productMigrationService';
import { productLocalCatalogRecovery } from './productLocalCatalogRecovery';
import { productConflictService } from './productConflictService';
import {
  PRODUCT_CATALOG_ENTITY_TYPES,
  PRODUCT_CATALOG_LAST_SEQ_KEY,
  PRODUCT_CATALOG_LABORATORY_LAST_SEQ_KEY,
  PRODUCTS_LABORATORY_LAST_SNAPSHOT_AT_META_KEY,
  PRODUCT_SYNC_STATUS
} from './productConstants';
import { notifyProductsChanged } from './productEvents';
import { serializeProductCatalogSyncError } from './productCatalogSyncDiagnostics';
import {
  markCloudPharmacyReceiptRejected,
  markInventoryEntryCloudConfirmedPending,
  markInventoryEntrySynced
} from '../inventory/inventoryEntryService';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import { hasCurrentActorPermission } from '../sync/actorPermission';
import { isLocalTenantAccessError } from '../tenant/localTenantGuard';
import { durableSnapshotService, buildSnapshotContextId } from '../sync/durableSnapshotService';
import { activeIngredientRepository } from '../pharmacy/activeIngredientRepository';
import { laboratoryRepository } from '../pharmacy/laboratoryRepository';
import { CLOUD_PHARMACY_LABORATORY_CAPABILITY } from '../sync/cloudSyncProtocolV2';
import { normalizePharmacyComposition } from '../pharmacy/pharmacyComposition';
import {
  assertProductInventoryMutationCurrent,
  assertProductInventoryOperationActorCurrent,
  captureProductInventoryMutation,
  getProductInventoryMutationRequirements
} from '../auth/productInventoryAuthority';

let registered = false;
let catalogPullSequence = 0;

const isOnline = () => typeof navigator === 'undefined' || navigator.onLine !== false;
export const getCatalogPullSequence = () => catalogPullSequence;
const getRuntimeLicenseKey = () => getLicenseKeyFromDetails(useAppStore.getState()?.licenseDetails);
const PRODUCT_CATALOG_READ_PERMISSIONS = Object.freeze(['products', 'pos', 'inventory']);

const getProductCatalogReadPermission = () => PRODUCT_CATALOG_READ_PERMISSIONS
  .find((permission) => hasCurrentActorPermission(permission)) || null;

const canMigrateProductCatalog = () => {
  const state = useAppStore.getState();
  if (typeof state?.canAccess !== 'function') return true;
  return state.canAccess('products') === true;
};

const asError = (response, fallback) => {
  const error = new Error(response?.message || response?.code || fallback);
  error.code = response?.code || fallback;
  error.response = response;
  return error;
};

const normalizeChangeSeq = (response, fallback = 0) => {
  const value = Number(response?.latest_change_seq ?? response?.latestChangeSeq ?? response?.change_seq ?? response?.changeSeq ?? fallback);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

const getExpectedVersion = (operation = {}) => {
  const value = Number(operation?.payload?.expectedVersion ?? operation?.payload?.expected_version);
  return Number.isFinite(value) && value > 0 ? value : null;
};

const isCatalogOperation = (operation = {}) => (
  operation.entityType === SYNC_ENTITY_TYPES.CATEGORY
  || operation.entityType === SYNC_ENTITY_TYPES.ACTIVE_INGREDIENT
  || operation.entityType === SYNC_ENTITY_TYPES.LABORATORY
  || operation.entityType === SYNC_ENTITY_TYPES.PRODUCT
  || operation.entityType === SYNC_ENTITY_TYPES.PRODUCT_BATCH
);

const responseProjectionForOperation = (operation = {}, response = {}) => {
  const byEntityType = {
    [SYNC_ENTITY_TYPES.CATEGORY]: response.category,
    [SYNC_ENTITY_TYPES.ACTIVE_INGREDIENT]: response.active_ingredient,
    [SYNC_ENTITY_TYPES.LABORATORY]: response.laboratory,
    [SYNC_ENTITY_TYPES.PRODUCT]: response.product,
    [SYNC_ENTITY_TYPES.PRODUCT_BATCH]: response.batch
  };
  const projection = byEntityType[operation.entityType];
  return projection?.id === operation.entityId ? projection : null;
};

const getCurrentCatalogRecord = async (operation = {}) => {
  if (!isCatalogOperation(operation) || typeof productLocalRepository.getCatalogRecordForSync !== 'function') {
    return null;
  }

  return productLocalRepository.getCatalogRecordForSync(
    operation.entityType,
    operation.entityId
  );
};

const operationIdentityMatches = (operation = {}, localMutationId) => (
  Boolean(localMutationId)
  && new Set([operation.idempotencyKey, operation.id].filter(Boolean)).has(localMutationId)
);

const isRecoveredCreateReplay = (operation = {}, current = null) => {
  const isCreateOperation = operation.operation === SYNC_OPERATIONS.CREATE
    || operation.operation === SYNC_OPERATIONS.UPSERT;
  if (!current || !isCreateOperation || getExpectedVersion(operation) !== null) {
    return false;
  }

  const currentVersion = Number(current.serverVersion ?? current.server_version);
  return (
    current.syncStatus === PRODUCT_SYNC_STATUS.SYNCED
    && (current.pendingOperationId === null || current.pendingOperationId === undefined)
    && (current.localMutationId === null || current.localMutationId === undefined)
    && Number.isFinite(currentVersion)
    && currentVersion > 0
  );
};

const isStaleLocalMutation = (operation = {}, current = null) => {
  if (!current) return false;

  if (current.localMutationId) return !operationIdentityMatches(operation, current.localMutationId);
  if (isRecoveredCreateReplay(operation, current)) return true;

  const expectedVersion = getExpectedVersion(operation);
  const currentVersion = Number(current.serverVersion ?? current.server_version);
  return expectedVersion !== null && Number.isFinite(currentVersion) && currentVersion > expectedVersion;
};

const isPreRpcSupersededMutation = (operation = {}, current = null) => (
  isStaleLocalMutation(operation, current)
);

const hasNewerLocalMutation = async (operation = {}) => (
  isStaleLocalMutation(operation, await getCurrentCatalogRecord(operation))
);

const createStaleConflictResponse = (operation = {}, response = null, phase = 'post_rpc') => ({
  ...(response || {}),
  success: false,
  code: 'STALE_LOCAL_MUTATION',
  message: 'La respuesta del outbox corresponde a una mutacion local anterior y no se aplico.',
  entityType: operation.entityType || null,
  entityId: operation.entityId || null,
  operationId: operation.id || operation.idempotencyKey || null,
  stalePhase: phase
});

const saveStaleConflict = async (operation, response, phase) => {
  await productConflictService.saveConflict({
    operation,
    response,
    source: 'productSyncHandler.pushOperation.stale_local_mutation'
  });
  notifyProductsChanged({
    source: 'productSyncHandler.pushOperation.stale_local_mutation',
    phase
  });
};

export const pullCatalogChanges = async (licenseKeyOverride = null, { actorHandle = null, force = false } = {}) => {
  const licenseKey = licenseKeyOverride || getRuntimeLicenseKey();
  if (!licenseKey || !isOnline()) return { skipped: true };
  const readPermission = getProductCatalogReadPermission();
  if (!readPermission) return { skipped: true, reason: 'actor_permission_missing' };
  const readHandle = actorHandle || actorRuntimeController.capture(readPermission);
  readHandle.assertCurrent(readPermission);
  const authorityHandle = readHandle.dataAuthorityMode
    ? readHandle
    : captureProductInventoryMutation({});
  if (readHandle.actorKey && authorityHandle.actorKey !== readHandle.actorKey) {
    throw asError({ code: 'ACTOR_CONTEXT_STALE' });
  }
  if (authorityHandle.dataAuthorityMode !== 'cloud') {
    return { skipped: true, reason: 'cloud_data_authority_unavailable' };
  }
  const syncSequence = ++catalogPullSequence;
  const actorGeneration = actorRuntimeController.getState().generation;
  const assertResponseContextCurrent = () => {
    assertProductInventoryMutationCurrent(authorityHandle);
    readHandle.assertCurrent(readPermission);
    if (getRuntimeLicenseKey() !== licenseKey) throw asError({ code: 'PRODUCT_CATALOG_TENANT_CHANGED' });
  };

  const snapshotProtocol = typeof productCloudRepository.negotiateSnapshotProtocol === 'function'
    ? await productCloudRepository.negotiateSnapshotProtocol({ licenseKey, actorHandle: readHandle }) : null;
  assertResponseContextCurrent();
  // This receipt repair requires an authorized Cloud read and only runs online;
  // keep it out of the administrative offline startup shell.
  const { productConfirmedProjectionReconciliation } = await import('./productConfirmedProjectionReconciliation');
  const confirmedProjectionReconciliation = await productConfirmedProjectionReconciliation.reconcileConfirmedOutboxProjections({
    licenseKey,
    actorHandle: authorityHandle,
    assertContextCurrent: assertResponseContextCurrent
  });
  assertResponseContextCurrent();
  if (confirmedProjectionReconciliation.reconciled > 0) {
    notifyProductsChanged({
      source: 'productSyncHandler.confirmedProjectionReconciliation',
      operation: 'reconciled',
      licenseKey, actorGeneration, syncSequence,
      applied: confirmedProjectionReconciliation.reconciled,
      timestamp: Date.now()
    });
  }
  const f02 = snapshotProtocol?.capabilities?.includes(CLOUD_PHARMACY_LABORATORY_CAPABILITY);
  const cursorKey = f02 ? PRODUCT_CATALOG_LABORATORY_LAST_SEQ_KEY : PRODUCT_CATALOG_LAST_SEQ_KEY;
  if (f02 && !await syncMetaService.getMeta(PRODUCTS_LABORATORY_LAST_SNAPSHOT_AT_META_KEY, null, { licenseKey })) {
    const permission = getProductCatalogReadPermission();
    if (!permission) return { applied: 0, skipped: true, reason: 'actor_permission_missing' };
    const handle = actorHandle?.dataAuthorityMode ? actorHandle : authorityHandle;
    assertResponseContextCurrent();
    const snapshot = await productMigrationService.pullFullSnapshot({ licenseKey, actorHandle: handle, snapshotProtocol });
    assertResponseContextCurrent();
    return { ...snapshot, syncSequence };
  }
  const snapshotContextId = buildSnapshotContextId({
    licenseKey,
    streamKey: 'product_catalog',
    scope: { entities: ['category', 'active_ingredient', ...(f02 ? ['laboratory'] : []), 'product', 'product_batch'], includeDeleted: true },
    actorHandle: readHandle
  });
  if (await durableSnapshotService.isActive({ licenseKey, streamKey: 'product_catalog', contextId: snapshotContextId })) {
    if (!force) {
      return {
        applied: 0,
        skipped: true,
        reason: 'snapshot_in_progress',
        syncDeferred: true,
        latestChangeSeq: Number(await syncMetaService.getMeta(cursorKey, 0, { licenseKey })) || 0,
        syncSequence
      };
    }
    const permission = getProductCatalogReadPermission();
    if (!permission) return { applied: 0, skipped: true, reason: 'actor_permission_missing' };
    const resumeHandle = actorHandle || actorRuntimeController.capture(permission);
    const resumed = await productMigrationService.pullFullSnapshot({ licenseKey, actorHandle: resumeHandle, ...(snapshotProtocol ? { snapshotProtocol } : {}) });
    assertResponseContextCurrent();
    if (resumed?.success !== true) {
      return { applied: 0, skipped: true, reason: 'snapshot_resume_pending', syncDeferred: true, syncSequence };
    }
    actorHandle = resumeHandle;
  }

  let sinceChangeSeq = await durableSnapshotService.getRecoveryStartSeq({
    licenseKey,
    streamKey: 'product_catalog',
    contextId: snapshotContextId,
    cursorKey: cursorKey,
    fallback: 0
  });
  let hasMore = true;
  let applied = 0;
  let syncDeferred = confirmedProjectionReconciliation.pending > 0;
  const changedProductIds = new Set();

  while (hasMore) {
    assertResponseContextCurrent();
    const pageSinceChangeSeq = sinceChangeSeq;
    const response = await productCloudRepository.pullCatalogChanges({
      licenseKey,
      sinceChangeSeq: pageSinceChangeSeq,
      limit: SYNC_LIMITS.DEFAULT_PULL_LIMIT,
      ...(snapshotProtocol ? { snapshotProtocol } : {}),
      actorHandle: readHandle
    });
    assertResponseContextCurrent();

    if (response?.success === false) {
      throw asError(response, 'PRODUCT_CHANGES_PULL_FAILED');
    }
    syncDeferred = syncDeferred || response?.sync_deferred === true || response?.syncDeferred === true;

    const counts = await productLocalRepository.applyCloudCatalog(response, {
      protectLocalChanges: true,
      actorHandle: authorityHandle,
      beforeWrite: assertResponseContextCurrent
    });
    assertResponseContextCurrent();
    if (counts.deferredCatalog) {
      throw asError({ code: 'PRODUCT_CATALOG_LOCAL_CHANGES_PENDING', retryable: true });
    }
    if (counts.deferredInventory > 0) {
      const error = new Error('Recepción farmacéutica local pendiente: no avanzar cursor ni sobrescribir existencias.');
      error.code = 'PHARMACY_INVENTORY_CATALOG_DEFERRED';
      error.catalogSyncContext = { phase: 'inventory_receipt_pending', licenseKey, retryable: true };
      throw error;
    }
    applied += counts.categories + counts.activeIngredients + (counts.laboratories || 0) + counts.products + counts.batches;
    for (const product of [...(response.products || []), ...(response.product ? [response.product] : [])]) {
      if (product?.id) changedProductIds.add(product.id);
    }
    for (const batch of [...(response.batches || []), ...(response.batch ? [response.batch] : [])]) {
      const productId = batch?.product_id || batch?.productId;
      if (productId) changedProductIds.add(productId);
    }

    if (counts.rejected?.length > 0) {
      const rejected = counts.rejected[0];
      const error = new Error('Cambios de catalogo aplicados parcialmente; se conserva el cursor para reintentar.');
      error.code = 'PRODUCT_CATALOG_CHANGES_PARTIAL';
      error.catalogSyncContext = {
        phase: 'snapshot_normalization', licenseKey, entityType: rejected.entityType,
        entityId: rejected.entityId, index: rejected.index, retryable: true
      };
      throw error;
    }

    const latestChangeSeq = normalizeChangeSeq(response, pageSinceChangeSeq);
    if (latestChangeSeq > pageSinceChangeSeq) {
      assertResponseContextCurrent();
      const advanced = await syncMetaService.advanceMeta(cursorKey, latestChangeSeq, { licenseKey });
      assertResponseContextCurrent();
      if (!Number.isSafeInteger(advanced) || advanced < latestChangeSeq) {
        throw asError({ code: 'POS_SYNC_CURSOR_PERSIST_FAILED' });
      }
      // The durable cursor is monotonic, but a historical reconciliation may
      // be paging from a lower snapshot reference. Keep this pull's cursor at
      // the exact response position so advanceMeta's larger stored value does
      // not skip the next page.
      sinceChangeSeq = latestChangeSeq;
    }

    hasMore = Boolean(response.has_more || response.hasMore) && latestChangeSeq > 0;
    if (latestChangeSeq <= pageSinceChangeSeq) {
      hasMore = false;
    }
  }

  const recoveryComplete = await durableSnapshotService.completeRecovery({
    licenseKey,
    streamKey: 'product_catalog',
    contextId: snapshotContextId,
    cursorKey: cursorKey,
    latestChangeSeq: sinceChangeSeq,
    hasMore,
    syncDeferred
  });
  assertResponseContextCurrent();
  syncDeferred = syncDeferred || recoveryComplete === false;
  if (applied > 0) {
    assertResponseContextCurrent();
    notifyProductsChanged({
      source: 'productSyncHandler.pullCatalogChanges',
      operation: syncDeferred ? 'sync-deferred' : 'synced',
      productIds: [...changedProductIds],
      applied,
      syncDeferred,
      syncSequence,
      licenseKey,
      actorGeneration,
      timestamp: Date.now()
    });
  }
  return {
    success: true,
    applied,
    productIds: [...changedProductIds],
    reconciledProjections: confirmedProjectionReconciliation.reconciled,
    latestChangeSeq: sinceChangeSeq,
    syncDeferred,
    syncSequence
  };
};

export const productSyncHandler = {
  actorPermissions: PRODUCT_CATALOG_READ_PERMISSIONS,

  async onStart({ licenseKey, reason = 'manual', force = false } = {}) {
    if (!licenseKey || !isOnline()) return { skipped: true };

    if (shouldDeferPosBootstrapStartHook(reason, { force })) {
      Logger.log('[Products/Sync] Snapshot/migracion inicial diferida por bootstrap inteligente.');
      return { skipped: true, deferred: true, reason: 'bootstrap_deferred_snapshot' };
    }

    try {
      const actorHandle = actorRuntimeController.capture();
      const canMigrateProducts = canMigrateProductCatalog();

      if (!canMigrateProducts) {
        const recovery = await productLocalCatalogRecovery.savePermissionBlockedWarning({ licenseKey });
        if (recovery?.blocked) {
          Logger.warn('[Products/Sync] Rescate de catalogo local bloqueado por permisos:', recovery);
          return recovery;
        }
        const snapshot = await productMigrationService.pullFullSnapshot({ licenseKey, actorHandle });
        return { ...snapshot, recovery, migrationSkipped: true };
      }

      return await productMigrationService.runInitialMigrationIfNeeded({ licenseKey, actorHandle });
    } catch (error) {
      if (isLocalTenantAccessError(error)) throw error;
      const diagnostic = serializeProductCatalogSyncError(error, {
        operation: 'product_sync_on_start', licenseKey
      });
      Logger.warn('[Products/Sync] Migracion/rescate de catalogo fallo sin bloquear app:', diagnostic);
      return { success: false, error, diagnostic };
    }
  },

  async onEvents(events = [], context = {}) {
    const licenseKey = context.licenseKey || getRuntimeLicenseKey();
    if (!licenseKey) return { applied: 0, skipped: true, reason: 'context_invalidated' };
    if (!isOnline()) return { applied: 0, skipped: true, reason: 'offline' };
    const readPermission = getProductCatalogReadPermission();
    if (!readPermission) {
      return { applied: 0, skipped: true, reason: 'actor_permission_missing' };
    }

    if (!context.force && events.length > 0) {
      const hasCatalogEvents = events.some((event) => PRODUCT_CATALOG_ENTITY_TYPES.has(event.entity_type || event.entityType));
      if (!hasCatalogEvents) return { applied: 0, skipped: true, reason: 'module_not_applicable' };
    }

    const actorHandle = actorRuntimeController.capture(readPermission);
    return pullCatalogChanges(licenseKey, { actorHandle, force: context.force === true });
  },

  async pushOperation(operation = {}, { actorHandle: outboxActor } = {}) {
    const licenseKey = operation.licenseKey || getRuntimeLicenseKey();
    if (!licenseKey) throw new Error('PRODUCT_OUTBOX_LICENSE_REQUIRED');

    const payload = operation.payload || {};
    const expectedVersion = getExpectedVersion(operation);
    const idempotencyKey = operation.idempotencyKey || operation.id;
    const op = operation.operation;
    const cloudInventoryEntry = operation.entityType === SYNC_ENTITY_TYPES.INVENTORY_ENTRY
      && payload.cloudInventoryEntry === true;
    const cloudConfirmation = cloudInventoryEntry || payload.cloudPharmacyReceipt === true;
    const pharmacyReceipt = operation.entityType === SYNC_ENTITY_TYPES.INVENTORY_ENTRY
      && (payload.cloudPharmacyReceipt === true || Boolean(payload.entry?.metadata?.pharmacyReceipt));
    const mutationRequirements = getProductInventoryMutationRequirements(operation);
    const actorRequirementFlags = { products: mutationRequirements.includes('products'), inventory: mutationRequirements.includes('inventory') };
    let actorHandle = null;
    // R2D rows carry an immutable actor origin. Pre-R2D catalog/inventory rows
    // intentionally have no actorSensitivity and retain their historical
    // tenant-scoped replay semantics; they must not be assigned currentActor
    // during replay. The cloud repository still validates the current request
    // context at the RPC boundary without persisting it into the old row.
    if (outboxActor && operation.actorSensitivity !== 'actor_bound') {
      outboxActor.assertCurrent();
      actorHandle = captureProductInventoryMutation(actorRequirementFlags);
    }
    if (mutationRequirements.length > 0 && operation.actorSensitivity === 'actor_bound') {
      try {
        if (!pharmacyReceipt && !cloudInventoryEntry) assertProductInventoryOperationActorCurrent(operation);
        actorHandle = captureProductInventoryMutation(actorRequirementFlags);
        // A restored session may verify or retry the same receipt as its
        // original actor. The request still checks live permissions on both ends.
        if ((pharmacyReceipt || cloudInventoryEntry) && operation.originActorKey !== actorHandle.actorKey) {
          assertProductInventoryOperationActorCurrent(operation);
        }
        assertProductInventoryMutationCurrent(actorHandle, actorRequirementFlags);
      } catch (error) {
        if (String(error?.code || '').startsWith('ACTOR_')) {
          const actorConflict = { success: false, code: error.code, message: 'La operacion local no puede ejecutarse con el actor actual.', entityType: operation.entityType || null, entityId: operation.entityId || null, operationId: operation.id || operation.idempotencyKey || null };
          await saveStaleConflict(operation, actorConflict, 'actor_context');
          return { conflict: actorConflict, success: false };
        }
        throw error;
      }
    }
    // Older tenant-scoped outbox rows have no immutable actor origin. Keep
    // that persisted contract intact, while binding this replay and its local
    // projection to the actor and data authority that execute it now.
    if (mutationRequirements.length > 0 && !actorHandle) {
      actorHandle = captureProductInventoryMutation(actorRequirementFlags);
    }
    const assertResponseContextCurrent = () => {
      if (actorHandle) assertProductInventoryMutationCurrent(actorHandle, actorRequirementFlags);
      if (getRuntimeLicenseKey() !== licenseKey) throw asError({ code: 'PRODUCT_CATALOG_TENANT_CHANGED' });
    };
    const preserveConfirmedProjectionPending = async (confirmedResponse, cause = null, projection = null) => {
      if (confirmedResponse?.success !== true || confirmedResponse.idempotency_key !== idempotencyKey) return null;
      if (operation.entityType === SYNC_ENTITY_TYPES.INVENTORY_ENTRY
        && confirmedResponse.clientLocalReconciliationPending !== true) {
        try {
          assertResponseContextCurrent();
          await markInventoryEntryCloudConfirmedPending(idempotencyKey, confirmedResponse, {
            beforeWrite: assertResponseContextCurrent
          });
        } catch {
          // The outbox result still carries the exact Cloud receipt. Do not write into a changed tenant.
        }
      }
      return {
        ...confirmedResponse,
        success: true,
        pending: true,
        cloudConfirmed: true,
        localReconciliationPending: true,
        localProjectionStatus: projection?.status || (cause?.code ? 'reconciliation_pending' : 'pending'),
        ...(cause?.code ? { localProjectionErrorCode: cause.code } : {})
      };
    };

    const currentBeforeRpc = await getCurrentCatalogRecord(operation);
    assertResponseContextCurrent();
    const expirationDateCorrection = payload.expirationDateCorrection || null;
    const expirationCloudSync = expirationDateCorrection
      ? await import('./productExpirationDateCorrectionCloudSync')
      : null;
    if (expirationDateCorrection) {
      const expectedVersion = getExpectedVersion(operation);
      if (!expirationCloudSync.isExpirationDateCorrectionReplayReady({
        operation, currentRecord: currentBeforeRpc, expectedVersion
      })) {
        const staleResponse = createStaleConflictResponse(operation, null, 'pre_rpc_expiration_date');
        await saveStaleConflict(operation, staleResponse, 'pre_rpc_expiration_date');
        return { conflict: staleResponse, success: false };
      }
    }
    if (isPreRpcSupersededMutation(operation, currentBeforeRpc)) {
      const staleResponse = createStaleConflictResponse(operation, null, 'pre_rpc');
      await saveStaleConflict(operation, staleResponse, 'pre_rpc');
      return { conflict: staleResponse, success: false };
    }

    let response;
    let verifyLegacyPharmacyReceipt = false;

    if (operation.entityType === SYNC_ENTITY_TYPES.LABORATORY) {
      response = await productCloudRepository.upsertLaboratory({
        actorHandle,
        licenseKey,
        laboratory: payload.laboratory,
        expectedVersion,
        idempotencyKey
      });
      if (response?.success === true) {
        if (response.idempotency_key !== idempotencyKey || !response.laboratory?.id) {
          throw asError({ code: 'PHARMACY_LABORATORY_CONFIRMATION_MISSING' }, 'PRODUCT_PUSH_FAILED');
        }
        if (await hasNewerLocalMutation(operation)) {
          const staleResponse = createStaleConflictResponse(operation, response, 'post_rpc');
          await saveStaleConflict(operation, staleResponse, 'post_rpc');
          return { conflict: staleResponse, success: false };
        }
        assertResponseContextCurrent();
        await laboratoryRepository.applyCloudRecord(response.laboratory, {
          localId: operation.entityId,
          actorHandle,
          beforeWrite: assertResponseContextCurrent
        });
        assertResponseContextCurrent();
        notifyProductsChanged({ source: 'productSyncHandler.laboratory', operation: 'synced', timestamp: Date.now() });
        return response;
      }
    } else if (operation.entityType === SYNC_ENTITY_TYPES.ACTIVE_INGREDIENT) {
      response = await productCloudRepository.upsertActiveIngredient({
        actorHandle,
        licenseKey,
        activeIngredient: payload.activeIngredient,
        expectedVersion,
        idempotencyKey
      });
      if (response?.success === true) {
        if (response.idempotency_key !== idempotencyKey || !response.active_ingredient?.id) {
          throw asError({ code: 'PHARMACY_ACTIVE_INGREDIENT_CONFIRMATION_MISSING' }, 'PRODUCT_PUSH_FAILED');
        }
        if (await hasNewerLocalMutation(operation)) {
          const staleResponse = createStaleConflictResponse(operation, response, 'post_rpc');
          await saveStaleConflict(operation, staleResponse, 'post_rpc');
          return { conflict: staleResponse, success: false };
        }
        assertResponseContextCurrent();
        await activeIngredientRepository.applyCloudRecord(response.active_ingredient, {
          localId: operation.entityId,
          actorHandle,
          beforeWrite: assertResponseContextCurrent
        });
        assertResponseContextCurrent();
        notifyProductsChanged({ source: 'productSyncHandler.activeIngredient', operation: 'synced', timestamp: Date.now() });
        return response;
      }
    } else if (operation.entityType === SYNC_ENTITY_TYPES.CATEGORY) {
      response = op === SYNC_OPERATIONS.DELETE
        ? await productCloudRepository.deleteCategory({
          actorHandle,
          licenseKey,
          categoryId: payload.categoryId || operation.entityId,
          expectedVersion,
          idempotencyKey
        })
        : await productCloudRepository.upsertCategory({
          actorHandle,
          licenseKey,
          category: payload.category,
          expectedVersion,
          idempotencyKey
        });
    } else if (operation.entityType === SYNC_ENTITY_TYPES.INVENTORY_ENTRY) {
      const cloudPharmacyReceipt = payload.cloudPharmacyReceipt === true;
      verifyLegacyPharmacyReceipt = !cloudPharmacyReceipt && Boolean(payload.entry?.metadata?.pharmacyReceipt);
      try {
        response = await productCloudRepository.addInventoryEntry({
          actorHandle,
          licenseKey,
          entry: payload.entry,
          ...(cloudPharmacyReceipt ? { cloudPharmacyReceipt } : {}),
          ...(verifyLegacyPharmacyReceipt ? { verifyLegacyPharmacyReceipt } : {}),
          idempotencyKey
        });
      } catch (error) {
        if (!cloudConfirmation || error?.code !== 'P0001'
          || !/^(PHARMACY_CLASSIFICATION_REQUIRED|PHARMACY_SPECIAL_RECEIPT_NOT_AVAILABLE|PHARMACY_BATCHES_REQUIRED|PHARMACY_PROVENANCE_REQUIRED|PHARMACY_BATCH_IDENTITY_REQUIRED|PHARMACY_RECEIPT_BATCH_MISMATCH|PHARMACY_EXISTING_BATCH_REQUIRED|PHARMACY_ARCHIVED_BATCH_EXISTS|PHARMACY_EXPIRED_BATCH|BATCH_EXPIRY_CONFLICT|STRICT_(EXPIRY|MANUFACTURER_BATCH)_REQUIRED|INVALID_QUANTITY|PRODUCT_NOT_FOUND|BATCH_NOT_FOUND)$/.test(error.message)) throw error;
        response = { success: false, code: error.message };
      }
      if (verifyLegacyPharmacyReceipt) {
        if (response?.success !== true || response.idempotency_key !== idempotencyKey
          || response.product?.id !== payload.entry.productId || !Array.isArray(response.batches)
          || !['confirmed', 'rejected'].includes(response.receipt_outcome)) {
          throw asError({ code: 'PHARMACY_INVENTORY_REVIEW_REQUIRED' }, 'PRODUCT_PUSH_FAILED');
        }
        if (response?.clientLocalReconciliationPending === true
          && response.clientIdempotencyKey === idempotencyKey) {
          return {
            ...response,
            pending: true,
            cloudConfirmed: true,
            localReconciliationPending: true,
            localProjectionStatus: 'pending'
          };
        }
        assertResponseContextCurrent();
        try {
          const applied = await productLocalRepository.applyCloudCatalog(response, {
            legacyReceipt: { productId: payload.entry.productId, batchId: payload.entry.batchId },
            protectLocalChanges: true,
            actorHandle,
            acknowledgedMutationId: idempotencyKey,
            beforeWrite: assertResponseContextCurrent
          });
          if (applied.deferredInventory || applied.deferredCatalog || applied.rejected.length) {
            throw asError({ code: 'PHARMACY_INVENTORY_REVIEW_REQUIRED' }, 'PRODUCT_PUSH_FAILED');
          }
          assertResponseContextCurrent();
          await markInventoryEntrySynced(idempotencyKey, response, { beforeWrite: assertResponseContextCurrent });
          notifyProductsChanged({ source: 'productSyncHandler.pharmacyReceiptReconciled', productId: operation.entityId });
          return response;
        } catch (error) {
          const pending = await preserveConfirmedProjectionPending(response, error, { status: 'reconciliation_pending' });
          if (pending) return pending;
          throw error;
        }
      }
      if (cloudConfirmation && response?.success === false
        && /^(PHARMACY_|BATCH_EXPIRY_CONFLICT$|PRODUCT_NOT_FOUND$|BATCH_PRODUCT_MISMATCH$|BATCH_NOT_FOUND$|INVALID_QUANTITY$|INVALID_UNIT_PRECISION$|STRICT_(EXPIRY|MANUFACTURER_BATCH)_REQUIRED$|STOCK_TRACKING_DISABLED$|VARIANT_REQUIRED$|IDEMPOTENCY_PAYLOAD_MISMATCH$)/.test(response.code)) {
        assertResponseContextCurrent();
        await markCloudPharmacyReceiptRejected(idempotencyKey, response.code);
        return response;
      }
    } else if (operation.entityType === SYNC_ENTITY_TYPES.PRODUCT_BATCH) {
      response = op === SYNC_OPERATIONS.DELETE
        ? await productCloudRepository.deleteProductBatch({
          actorHandle,
          licenseKey,
          batchId: payload.batchId || operation.entityId,
          expectedVersion,
          idempotencyKey
        })
        : expirationDateCorrection
          ? await productCloudRepository.updateProductBatchExpiration({
            actorHandle,
            licenseKey,
            batchId: expirationDateCorrection.batchId,
            productId: expirationDateCorrection.productId,
            datePatch: expirationDateCorrection.datePatch,
            expectedVersion,
            idempotencyKey
          })
        : await productCloudRepository.upsertProductBatch({
          actorHandle,
          licenseKey,
          batch: payload.batch,
          expectedVersion,
          idempotencyKey
        });
    } else if (op === SYNC_OPERATIONS.DELETE) {
      response = await productCloudRepository.deleteProduct({
        actorHandle,
        licenseKey,
        productId: payload.productId || operation.entityId,
        expectedVersion,
        idempotencyKey
      });
    } else if (op === SYNC_OPERATIONS.TOGGLE_STATUS) {
      response = await productCloudRepository.toggleProductStatus({
        actorHandle,
        licenseKey,
        productId: payload.productId || operation.entityId,
        isActive: payload.isActive,
        expectedVersion,
        idempotencyKey
      });
    } else {
      if (payload.product?.laboratory_id) {
        const lab = await laboratoryRepository.getById(payload.product.laboratory_id);
        if (!lab) throw asError({ code: 'PHARMACY_LABORATORY_REFERENCE_MISSING' }, 'PRODUCT_PUSH_FAILED');
        if (lab.syncStatus !== PRODUCT_SYNC_STATUS.SYNCED || !lab.serverVersion) {
          const error = asError({ code: 'PRODUCT_LABORATORY_DEPENDENCY_PENDING', retryable: true }, 'PRODUCT_PUSH_FAILED');
          error.retryable = true;
          throw error;
        }
        // A claimed operation cannot be rewritten with a different payload
        // under the same idempotency key. Only the repository's atomic
        // unclaimed-outbox remap may change this dependency.
        if (payload.product.laboratory_id !== lab.id) {
          const conflict = {
            success: false,
            code: 'PHARMACY_LABORATORY_OUTBOX_REMAP_RECONCILIATION_REQUIRED',
            entityType: operation.entityType,
            entityId: operation.entityId,
            originalIdempotencyKey: operation.idempotencyKey || operation.id,
            previousLaboratoryId: payload.product.laboratory_id,
            canonicalLaboratoryId: lab.id,
            canonicalLaboratoryName: lab.name,
            attempts: Number(operation.attempts || 0),
            requiresCloudReconciliation: true
          };
          await syncOutboxService.markConflict(operation.id, conflict, {
            licenseKey,
            claimToken: operation.claimToken || null
          });
          await productConflictService.saveConflict({
            operation,
            response: conflict,
            source: 'productSyncHandler.laboratoryRemap'
          });
          notifyProductsChanged({ source: 'productSyncHandler.laboratoryRemap.conflict', productId: operation.entityId });
          return { conflict, success: false };
        }
      }
      const compositionValue = payload.product?.metadata?.pharmacy?.composition
        ?? payload.product?.pharmacy?.composition;
      if (compositionValue !== undefined && compositionValue !== null) {
        const composition = normalizePharmacyComposition(compositionValue);
        if (!composition) throw asError({ code: 'PHARMACY_COMPOSITION_INVALID' }, 'PRODUCT_PUSH_FAILED');
        for (const component of composition.activeIngredients) {
          const activeIngredient = await activeIngredientRepository.getById(component.activeIngredientId);
          if (!activeIngredient) throw asError({ code: 'PHARMACY_ACTIVE_INGREDIENT_REFERENCE_MISSING' }, 'PRODUCT_PUSH_FAILED');
          if (activeIngredient.syncStatus !== PRODUCT_SYNC_STATUS.SYNCED || !activeIngredient.serverVersion) {
            const error = asError({ code: 'PRODUCT_ACTIVE_INGREDIENT_DEPENDENCY_PENDING', retryable: true }, 'PRODUCT_PUSH_FAILED');
            error.retryable = true;
            throw error;
          }
        }
      }
      await ensureCloudProductCategory({
        licenseKey,
        categoryId: payload.product?.category_id ?? payload.product?.categoryId,
        actorHandle,
        assertContextCurrent: assertResponseContextCurrent
      });
      response = await productCloudRepository.upsertProduct({
        actorHandle,
        licenseKey,
        product: payload.product,
        initialBatches: payload.initialBatches || [],
        isNewProduct: payload.isNewProduct === true || operation.operation === SYNC_OPERATIONS.CREATE,
        expectedVersion,
        idempotencyKey
      });
    }

    const authorityChangedAfterConfirmedRpc = response?.clientLocalReconciliationPending === true
      && response.clientIdempotencyKey === idempotencyKey
      && response.idempotency_key === idempotencyKey;
    if (actorHandle && !authorityChangedAfterConfirmedRpc) {
      assertProductInventoryMutationCurrent(actorHandle, actorRequirementFlags);
    }

    if (productConflictService.isConflictResponse(response)) {
      await productConflictService.saveConflict({
        operation,
        response,
        source: 'productSyncHandler.pushOperation'
      });
      notifyProductsChanged({ source: 'productSyncHandler.pushOperation.conflict' });
      return { conflict: response, success: false };
    }

    if (response?.success === false) {
      throw asError(response, 'PRODUCT_PUSH_FAILED');
    }

    if (expirationDateCorrection
      && !expirationCloudSync.isExpirationDateCorrectionReplayConfirmed(response, operation)) {
      throw asError({ code: 'BATCH_EXPIRATION_DATE_CONFIRMATION_MISSING' }, 'PRODUCT_PUSH_FAILED');
    }

    if (operation.entityType === SYNC_ENTITY_TYPES.PRODUCT
      && op !== SYNC_OPERATIONS.DELETE
      && op !== SYNC_OPERATIONS.TOGGLE_STATUS) {
      const confirmationError = getProductCloudConfirmationError(response, payload.product || {});
      if (confirmationError) throw asError(confirmationError, 'PRODUCT_PUSH_FAILED');
    }

    // A timeout or malformed RPC reply never proves that a receipt committed.
    // The same key is retried; only a verified canonical movement may be acked.
    if (operation.entityType === SYNC_ENTITY_TYPES.INVENTORY_ENTRY && (
      response?.success !== true
      || !response?.inventory_movement?.id
      || response?.idempotency_key !== idempotencyKey
      || (cloudConfirmation && (
        response.product?.id !== operation.entityId || !response.batch?.id
        || response.batch?.product_id !== operation.entityId
      ))
    )) {
      throw asError({ code: 'INVENTORY_RECEIPT_CONFIRMATION_MISSING' }, 'PRODUCT_PUSH_FAILED');
    }

    if (authorityChangedAfterConfirmedRpc) {
      const pending = await preserveConfirmedProjectionPending(response, null, { status: 'context_changed' });
      if (pending) return pending;
    }

    if (await hasNewerLocalMutation(operation)) {
      const staleResponse = createStaleConflictResponse(operation, response, 'post_rpc');
      await saveStaleConflict(operation, staleResponse, 'post_rpc');
      return { conflict: staleResponse, success: false };
    }

    if (expirationDateCorrection) {
      const applied = await expirationCloudSync.reconcileExpirationDateCorrectionReplay({
        operation,
        response,
        idempotencyKey,
        actorHandle,
        getCurrentCatalogRecord,
        beforeWrite: assertResponseContextCurrent
      });
      if (!applied?.applied) {
        const staleResponse = createStaleConflictResponse(operation, response, 'post_rpc_expiration_date');
        await saveStaleConflict(operation, staleResponse, 'post_rpc_expiration_date');
        return { conflict: staleResponse, success: false };
      }
      return response;
    }

    const responseProjection = responseProjectionForOperation(operation, response);
    const acknowledgedOutbox = isCatalogOperation(operation) && responseProjection && operation.id
      ? {
        id: operation.id,
        licenseKey,
        entityType: operation.entityType,
        entityId: operation.entityId,
        idempotencyKey,
        result: response
      }
      : null;
    let applied;
    try {
      applied = await productLocalRepository.applyCloudCatalog(response, {
        ...(cloudConfirmation ? {
          requireInventoryProjection: true,
          requiredInventoryProductId: payload.entry?.productId || operation.entityId || null,
          ...(payload.entry?.batchId ? { requiredInventoryBatchId: payload.entry.batchId } : {}),
          requiredInventoryBatch: pharmacyReceipt || Boolean(payload.entry?.batchId)
        } : {}),
        protectLocalChanges: true,
        actorHandle,
        acknowledgedMutationId: idempotencyKey,
        ...(acknowledgedOutbox ? { acknowledgedOutbox } : {}),
        beforeWrite: assertResponseContextCurrent
      });
      assertResponseContextCurrent();
      if (applied?.rejected?.length || applied?.deferredCatalog || applied?.deferredInventory) {
        const pending = await preserveConfirmedProjectionPending(response, asError({ code: cloudConfirmation
          ? 'INVENTORY_RECEIPT_PROJECTION_PENDING'
          : 'PRODUCT_CATALOG_LOCAL_CHANGES_PENDING' }, 'PRODUCT_PUSH_FAILED'), applied);
        if (pending) return pending;
        throw asError({ code: cloudConfirmation
          ? 'INVENTORY_RECEIPT_PROJECTION_PENDING'
          : 'PRODUCT_CATALOG_LOCAL_CHANGES_PENDING' }, 'PRODUCT_PUSH_FAILED');
      }
    } catch (error) {
      const pending = await preserveConfirmedProjectionPending(response, error, applied);
      if (pending) return pending;
      throw error;
    }

    if (operation.entityType === SYNC_ENTITY_TYPES.INVENTORY_ENTRY) {
      assertResponseContextCurrent();
      await markInventoryEntrySynced(idempotencyKey, response, { beforeWrite: assertResponseContextCurrent });
    }

    // A write ACK confirms this mutation only; pullCatalogChanges owns the read cursor.
    const changedProductId = operation.entityType === SYNC_ENTITY_TYPES.INVENTORY_ENTRY
      ? operation.entityId : operation.entityType === SYNC_ENTITY_TYPES.PRODUCT
      ? (payload.productId || payload.product?.id || operation.entityId)
      : (
        operation.entityType === SYNC_ENTITY_TYPES.PRODUCT_BATCH
          ? (payload.batch?.product_id || payload.batch?.productId || response?.batch?.product_id || response?.batch?.productId)
          : null
      );
    notifyProductsChanged({
      source: 'productSyncHandler.pushOperation',
      operation: 'synced',
      productId: changedProductId,
      productIds: changedProductId ? [changedProductId] : [],
      timestamp: Date.now()
    });
    return response;
  }
};

export const registerProductSyncHandler = () => {
  if (registered) return false;

  posSyncOrchestrator.registerEntitySyncHandler(SYNC_ENTITY_TYPES.CATEGORY, productSyncHandler);
  posSyncOrchestrator.registerEntitySyncHandler(SYNC_ENTITY_TYPES.ACTIVE_INGREDIENT, productSyncHandler);
  posSyncOrchestrator.registerEntitySyncHandler(SYNC_ENTITY_TYPES.LABORATORY, productSyncHandler);
  posSyncOrchestrator.registerEntitySyncHandler(SYNC_ENTITY_TYPES.PRODUCT, productSyncHandler);
  posSyncOrchestrator.registerEntitySyncHandler(SYNC_ENTITY_TYPES.PRODUCT_BATCH, productSyncHandler);
  posSyncOrchestrator.registerEntitySyncHandler(SYNC_ENTITY_TYPES.INVENTORY_ENTRY, productSyncHandler);
  registered = true;
  Logger.log('[Products/Sync] Handler de catalogo registrado. Incluye movimientos de inventario para Fase 6C.');
  return true;
};

registerProductSyncHandler();

export default productSyncHandler;
