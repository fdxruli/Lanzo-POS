import { beforeEach, describe, expect, it, vi } from 'vitest';

const snapshotPage = (rows = {}) => ({
  success: true, snapshot_contract: 'keyset_reference_v1', snapshot_contract_version: 1,
  snapshot_reference_change_seq: 8, safe_change_seq: 8, sync_deferred: false,
  categories: [], products: [], batches: [], limit: 500,
  has_more: false, snapshot_complete: true, next_page_cursor: null, ...rows
});

const mocks = vi.hoisted(() => ({
  getState: vi.fn(),
  runMigration: vi.fn(),
  runRecovery: vi.fn(),
  reconcileConfirmedOutboxProjections: vi.fn(),
  upsertProduct: vi.fn(),
  addInventoryEntry: vi.fn(),
  markReceiptSynced: vi.fn(),
  markReceiptPending: vi.fn(),
  markReceiptRejected: vi.fn(),
  upsertCategory: vi.fn(),
  upsertProductBatch: vi.fn(),
  updateProductBatchExpiration: vi.fn(),
  pullCatalogSnapshot: vi.fn(),
  deleteProduct: vi.fn(),
  deleteCategory: vi.fn(),
  deleteProductBatch: vi.fn(),
  saveConflict: vi.fn(),
  applyCloudCatalog: vi.fn(),
  applyExpirationDateCorrectionCloud: vi.fn(),
  getCatalogRecordForSync: vi.fn(),
  getCategoryById: vi.fn(),
  getBatchesByProductId: vi.fn(),
  listOperationsForEntity: vi.fn(),
  setMeta: vi.fn(),
  getMeta: vi.fn(),
  advanceMeta: vi.fn(),
  pullCatalogChanges: vi.fn(),
  getProductInventoryMutationRequirements: vi.fn(),
  assertProductInventoryOperationActorCurrent: vi.fn(),
  captureProductInventoryMutation: vi.fn(),
  assertProductInventoryMutationCurrent: vi.fn()
}));

vi.mock('../../auth/actorRuntimeController', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    actorRuntimeController: {
      ...actual.actorRuntimeController,
      capture: vi.fn(() => ({ assertCurrent: vi.fn() })),
      getState: vi.fn(() => ({ status: 'granted', permissions: ['products'] }))
    }
  };
});

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: { getState: mocks.getState }
}));
vi.mock('../../auth/productInventoryAuthority', () => ({
  getProductInventoryMutationRequirements: mocks.getProductInventoryMutationRequirements,
  assertProductInventoryOperationActorCurrent: mocks.assertProductInventoryOperationActorCurrent,
  captureProductInventoryMutation: mocks.captureProductInventoryMutation,
  assertProductInventoryMutationCurrent: mocks.assertProductInventoryMutationCurrent,
  actorOriginFromHandle: vi.fn()
}));
vi.mock('../../sync/posSyncOrchestrator', () => ({
  posSyncOrchestrator: { registerEntitySyncHandler: vi.fn() }
}));
vi.mock('../../sync/syncMetaService', () => ({ syncMetaService: {
  getMeta: mocks.getMeta,
  advanceMeta: mocks.advanceMeta,
  setMeta: mocks.setMeta
} }));
vi.mock('../../sync/syncOutboxService', () => ({ syncOutboxService: {
  listOperationsForEntity: mocks.listOperationsForEntity
} }));
vi.mock('../productMigrationService', () => ({ productMigrationService: {
  runInitialMigrationIfNeeded: mocks.runMigration,
  pullFullSnapshot: vi.fn()
} }));
vi.mock('../productLocalCatalogRecovery', () => ({ productLocalCatalogRecovery: {
  runUnsyncedCatalogRecovery: mocks.runRecovery,
  savePermissionBlockedWarning: vi.fn()
} }));
vi.mock('../productConfirmedProjectionReconciliation', () => ({
  productConfirmedProjectionReconciliation: {
    reconcileConfirmedOutboxProjections: mocks.reconcileConfirmedOutboxProjections
  }
}));
vi.mock('../productCloudRepository', () => ({ productCloudRepository: {
  upsertProduct: mocks.upsertProduct,
  addInventoryEntry: mocks.addInventoryEntry,
  upsertCategory: mocks.upsertCategory,
  upsertProductBatch: mocks.upsertProductBatch,
  updateProductBatchExpiration: mocks.updateProductBatchExpiration,
  negotiateSnapshotProtocol: async () => ({ supported: true }),
  pullCatalogSnapshot: mocks.pullCatalogSnapshot,
  deleteProduct: mocks.deleteProduct,
  deleteCategory: mocks.deleteCategory,
  deleteProductBatch: mocks.deleteProductBatch,
  pullCatalogChanges: mocks.pullCatalogChanges
} }));
vi.mock('../productLocalRepository', () => ({ productLocalRepository: {
  applyCloudCatalog: mocks.applyCloudCatalog,
  getCatalogRecordForSync: mocks.getCatalogRecordForSync,
  getCategoryById: mocks.getCategoryById,
  getBatchesByProductId: mocks.getBatchesByProductId
} }));
vi.mock('../productExpirationDateCorrectionCloudSync', () => ({
  isExpirationDateCorrectionReplayConfirmed: vi.fn(() => true),
  isExpirationDateCorrectionReplayReady: vi.fn(({ operation, currentRecord, expectedVersion }) => {
    const snapshot = operation?.payload?.batchSnapshot;
    return Boolean(snapshot && currentRecord)
      && String(snapshot.id) === String(operation.entityId)
      && String(snapshot.productId) === String(currentRecord.productId)
      && Number(currentRecord.serverVersion ?? currentRecord.server_version) === expectedVersion
      && currentRecord.syncStatus === 'pending'
      && currentRecord.pendingOperationId === (operation.idempotencyKey || operation.id)
      && currentRecord.localMutationId === (operation.idempotencyKey || operation.id)
      && ['stock', 'committedStock', 'cost', 'price', 'updateGlobalPrice']
        .every((field) => snapshot[field] === currentRecord[field]);
  }),
  reconcileExpirationDateCorrectionReplay: vi.fn(async (args) => {
    const correction = args.operation.payload.expirationDateCorrection;
    return mocks.applyExpirationDateCorrectionCloud({
      batchSnapshot: args.operation.payload.batchSnapshot,
      datePatch: correction.datePatch,
      responseBatch: args.response.batch,
      idempotencyKey: args.idempotencyKey,
      pending: true,
      actorHandle: args.actorHandle
    });
  })
}));
vi.mock('../productConflictService', () => ({ productConflictService: {
  isConflictResponse: (response) => response?.code === 'VERSION_CONFLICT',
  saveConflict: mocks.saveConflict
} }));
vi.mock('../productEvents', () => ({ notifyProductsChanged: vi.fn() }));
vi.mock('../../inventory/inventoryEntryService', () => ({
  markInventoryEntrySynced: mocks.markReceiptSynced,
  markInventoryEntryCloudConfirmedPending: mocks.markReceiptPending,
  markCloudPharmacyReceiptRejected: mocks.markReceiptRejected
}));
vi.mock('../../Logger', () => ({ default: {
  log: vi.fn(),
  warn: vi.fn()
} }));
vi.mock('../../tenant/localTenantGuard', () => ({
  isLocalTenantAccessError: vi.fn(() => false)
}));

import { SYNC_ENTITY_TYPES, SYNC_OPERATIONS } from '../../sync/syncConstants';
import { productSyncHandler, pullCatalogChanges } from '../productSyncHandler';

describe('product sync repeated cutover safety', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getProductInventoryMutationRequirements.mockImplementation(() => []);
    mocks.captureProductInventoryMutation.mockImplementation(() => ({
      actorType: 'admin', actorId: 'admin-cutover-handler', actorKey: 'admin:cutover-handler', generation: 1,
      dataAuthorityMode: 'cloud', dataAuthorityLicenseKey: 'CUTOVER-HANDLER',
      assertCurrent: vi.fn()
    }));
    mocks.assertProductInventoryMutationCurrent.mockImplementation((handle) => handle?.assertCurrent?.());
    mocks.getState.mockReturnValue({
      canAccess: () => true,
      licenseDetails: { license_key: 'CUTOVER-HANDLER' }
    });
    mocks.runMigration.mockResolvedValue({
      success: true,
      recovery: { success: true, recovered: 1 }
    });
    mocks.runRecovery.mockResolvedValue({ success: true, skipped: true, reason: 'no_unsynced_catalog' });
    mocks.reconcileConfirmedOutboxProjections.mockResolvedValue({ success: true, reconciled: 0, pending: 0 });
    mocks.applyCloudCatalog.mockResolvedValue({ categories: 0, products: 1, batches: 0, rejected: [] });
    mocks.getCatalogRecordForSync.mockResolvedValue(null);
    mocks.getCategoryById.mockResolvedValue(null);
    mocks.getBatchesByProductId.mockResolvedValue([]);
    mocks.listOperationsForEntity.mockResolvedValue([]);
    mocks.getMeta.mockResolvedValue(12);
    mocks.advanceMeta.mockImplementation(async (_key, value) => value);
    mocks.pullCatalogSnapshot.mockResolvedValue({
      ...snapshotPage(), categories: [], products: [], batches: [], has_more: false
    });
  });

  const receiptOperation = {
    licenseKey: 'CUTOVER-HANDLER', entityType: SYNC_ENTITY_TYPES.INVENTORY_ENTRY,
    entityId: 'medicine-1', idempotencyKey: 'original-receipt',
    payload: { cloudPharmacyReceipt: true, entry: {
      productId: 'medicine-1', batchId: 'batch-1', metadata: { pharmacyReceipt: { version: 1 } }
    } }
  };

  it('returns a legacy batch increase as a terminal conflict without replaying a purchase', async () => {
    const operation = {
      licenseKey: 'CUTOVER-HANDLER', entityType: SYNC_ENTITY_TYPES.PRODUCT_BATCH,
      operation: SYNC_OPERATIONS.UPSERT, entityId: 'lot-a', id: 'outbox-a', idempotencyKey: 'old-key',
      payload: { batch: { id: 'lot-a', product_id: 'product-a', stock: 3, cost: 90 }, expectedVersion: 1,
        cashMovementId: 'original-cash' }
    };
    const response = { success: false, code: 'VERSION_CONFLICT', idempotency_key: 'old-key',
      reason: 'PHARMACY_BATCH_STOCK_INCREASE_REQUIRES_DOCUMENTED_RECEIPT' };
    mocks.upsertProductBatch.mockResolvedValueOnce(response);
    await expect(productSyncHandler.pushOperation(operation)).resolves.toEqual({ success: false, conflict: response });
    expect(mocks.upsertProductBatch).toHaveBeenCalledWith(expect.objectContaining({
      batch: operation.payload.batch, expectedVersion: 1, idempotencyKey: 'old-key'
    }));
    expect(mocks.saveConflict).toHaveBeenCalledWith(expect.objectContaining({ operation, response }));
    expect(mocks.applyCloudCatalog).not.toHaveBeenCalled();
    expect(mocks.addInventoryEntry).not.toHaveBeenCalled();
  });

  it('recovers a pending expiry patch with its original version and never replays a full batch upsert', async () => {
    const batchSnapshot = {
      id: 'batch-date-only', productId: 'product-date-only', stock: 8, committedStock: 2,
      cost: 4.5, price: 9, updateGlobalPrice: true,
      expiryDate: '2026-12-15T00:00:00.000Z', alertTargetDate: '2026-12-15T00:00:00.000Z',
      serverVersion: 5, createdAt: '2026-11-01T00:00:00.000Z'
    };
    const datePatch = { expiryDate: '2026-12-20T00:00:00.000Z', alertTargetDate: '2026-12-20T00:00:00.000Z' };
    const idempotencyKey = 'expiration_date:batch-date-only:5:expiryTarget';
    const operation = {
      licenseKey: 'CUTOVER-HANDLER', entityType: SYNC_ENTITY_TYPES.PRODUCT_BATCH,
      operation: SYNC_OPERATIONS.UPSERT, entityId: batchSnapshot.id,
      id: idempotencyKey, idempotencyKey, actorSensitivity: 'actor_bound',
      actorOwnershipStatus: 'bound', originActorKey: 'actor-date-editor',
      payload: {
        expectedVersion: 5,
        batchSnapshot,
        expirationDateCorrection: { batchId: batchSnapshot.id, productId: batchSnapshot.productId, datePatch }
      }
    };
    const localPending = {
      ...batchSnapshot,
      ...datePatch,
      syncStatus: 'pending', pendingOperationId: idempotencyKey, localMutationId: idempotencyKey
    };
    const actorHandle = { actorKey: 'actor-date-editor', assertCurrent: vi.fn() };
    const response = {
      success: true, idempotency_key: idempotencyKey, server_version: 6,
      batch: {
        id: batchSnapshot.id, product_id: batchSnapshot.productId, server_version: 6,
        expiry_date: datePatch.expiryDate, alert_target_date: datePatch.alertTargetDate
      }
    };
    mocks.getProductInventoryMutationRequirements.mockReturnValue(['inventory']);
    mocks.captureProductInventoryMutation.mockReturnValue(actorHandle);
    mocks.getCatalogRecordForSync.mockResolvedValue(localPending);
    mocks.updateProductBatchExpiration.mockResolvedValue(response);
    mocks.applyExpirationDateCorrectionCloud.mockResolvedValue({ applied: true });

    await expect(productSyncHandler.pushOperation(operation)).resolves.toEqual(response);

    expect(mocks.updateProductBatchExpiration).toHaveBeenCalledWith(expect.objectContaining({
      batchId: batchSnapshot.id,
      productId: batchSnapshot.productId,
      datePatch,
      expectedVersion: 5,
      idempotencyKey
    }));
    expect(mocks.applyExpirationDateCorrectionCloud).toHaveBeenCalledWith(expect.objectContaining({
      batchSnapshot, datePatch, responseBatch: response.batch, idempotencyKey, pending: true
    }));
    expect(mocks.upsertProductBatch).not.toHaveBeenCalled();
    expect(mocks.applyCloudCatalog).not.toHaveBeenCalled();
  });

  it('blocks replay when local stock changed after the pending expiry patch was queued', async () => {
    const batchSnapshot = {
      id: 'batch-date-stock-change', productId: 'product-date-stock-change', stock: 8,
      cost: 4, price: 9, updateGlobalPrice: true, serverVersion: 5,
      expiryDate: '2026-12-15T00:00:00.000Z', alertTargetDate: '2026-12-15T00:00:00.000Z'
    };
    const idempotencyKey = 'expiration_date:batch-date-stock-change:5:expiryTarget';
    const operation = {
      licenseKey: 'CUTOVER-HANDLER', entityType: SYNC_ENTITY_TYPES.PRODUCT_BATCH,
      operation: SYNC_OPERATIONS.UPSERT, entityId: batchSnapshot.id,
      id: idempotencyKey, idempotencyKey,
      payload: {
        expectedVersion: 5,
        batchSnapshot,
        expirationDateCorrection: {
          batchId: batchSnapshot.id, productId: batchSnapshot.productId,
          datePatch: { expiryDate: '2026-12-20T00:00:00.000Z' }
        }
      }
    };
    mocks.getCatalogRecordForSync.mockResolvedValue({
      ...batchSnapshot, stock: 7, expiryDate: '2026-12-20T00:00:00.000Z',
      syncStatus: 'pending', pendingOperationId: idempotencyKey, localMutationId: idempotencyKey
    });

    const result = await productSyncHandler.pushOperation(operation);

    expect(result).toMatchObject({
      success: false,
      conflict: { code: 'STALE_LOCAL_MUTATION', stalePhase: 'pre_rpc_expiration_date' }
    });
    expect(mocks.updateProductBatchExpiration).not.toHaveBeenCalled();
    expect(mocks.upsertProductBatch).not.toHaveBeenCalled();
  });

  it('preserves an uncertain receipt and applies only a confirmed retry of the same key', async () => {
    const response = { success: true, idempotency_key: 'original-receipt', inventory_movement: { id: 'movement-1' },
      product: { id: 'medicine-1' }, batch: { id: 'batch-1', product_id: 'medicine-1' } };
    mocks.addInventoryEntry.mockRejectedValueOnce(new Error('Network timeout')).mockResolvedValueOnce(response);

    await expect(productSyncHandler.pushOperation(receiptOperation)).rejects.toThrow('Network timeout');
    expect(mocks.markReceiptSynced).not.toHaveBeenCalled();
    expect(mocks.applyCloudCatalog).not.toHaveBeenCalled();

    await expect(productSyncHandler.pushOperation(receiptOperation)).resolves.toEqual(response);
    expect(mocks.addInventoryEntry.mock.calls.map(([entry]) => entry.idempotencyKey))
      .toEqual(['original-receipt', 'original-receipt']);
    expect(mocks.applyCloudCatalog).toHaveBeenCalledWith(response, expect.objectContaining({
      requireInventoryProjection: true, protectLocalChanges: true,
      acknowledgedMutationId: 'original-receipt', beforeWrite: expect.any(Function)
    }));
    expect(mocks.markReceiptSynced).toHaveBeenCalledWith('original-receipt', response, {
      beforeWrite: expect.any(Function)
    });
    expect(mocks.setMeta).not.toHaveBeenCalled();
  });

  it('confirms a general pharmacy receipt through the generic RPC and requires its lot projection', async () => {
    const op = { ...receiptOperation, payload: { cloudInventoryEntry: true,
      entry: { productId: 'medicine-1', batchId: null } } };
    const response = { success: true, idempotency_key: op.idempotencyKey, inventory_movement: { id: 'movement-1' },
      product: { id: 'medicine-1' }, batch: { id: 'batch-1', product_id: 'medicine-1' } };
    mocks.addInventoryEntry.mockResolvedValueOnce({ ...response, batch: null }).mockResolvedValueOnce(response);
    await expect(productSyncHandler.pushOperation(op)).rejects.toMatchObject({ code: 'INVENTORY_RECEIPT_CONFIRMATION_MISSING' });
    expect(mocks.applyCloudCatalog).not.toHaveBeenCalled();
    await expect(productSyncHandler.pushOperation(op)).resolves.toEqual(response);
    for (const [args] of mocks.addInventoryEntry.mock.calls) {
      expect(args).toMatchObject({ idempotencyKey: op.idempotencyKey, entry: op.payload.entry });
      expect(args.cloudPharmacyReceipt).toBeUndefined();
    }
    expect(mocks.applyCloudCatalog).toHaveBeenCalledWith(response, expect.objectContaining({
      requireInventoryProjection: true, protectLocalChanges: true,
      acknowledgedMutationId: op.idempotencyKey, beforeWrite: expect.any(Function)
    }));
    expect(mocks.markReceiptSynced).toHaveBeenCalledWith(op.idempotencyKey, response, {
      beforeWrite: expect.any(Function)
    });
  });

  it.each(['PHARMACY_EXPIRED_BATCH', 'BATCH_EXPIRY_CONFLICT', 'PHARMACY_EXISTING_BATCH_REQUIRED',
    'PHARMACY_ARCHIVED_BATCH_EXISTS'])('releases a rejected generic receipt without stock projection for %s', async (code) => {
    const op = { ...receiptOperation, payload: { cloudInventoryEntry: true,
      entry: { productId: 'other', batchId: null } } };
    mocks.addInventoryEntry.mockRejectedValueOnce({ code: 'P0001', message: code });
    await expect(productSyncHandler.pushOperation(op)).resolves.toMatchObject({ success: false, code });
    expect(mocks.markReceiptRejected).toHaveBeenCalledWith(op.idempotencyKey, code);
    expect(mocks.applyCloudCatalog).not.toHaveBeenCalled();
  });

  it('records a definitive validation rejection without applying a stock projection', async () => {
    mocks.addInventoryEntry.mockRejectedValueOnce({ code: 'P0001', message: 'BATCH_NOT_FOUND' });
    await expect(productSyncHandler.pushOperation(receiptOperation)).resolves.toMatchObject({
      success: false, code: 'BATCH_NOT_FOUND'
    });
    expect(mocks.markReceiptRejected).toHaveBeenCalledWith('original-receipt', 'BATCH_NOT_FOUND');
    expect(mocks.applyCloudCatalog).not.toHaveBeenCalled();
  });

  it('preserves a confirmed receipt when its required local product or lot projection fails', async () => {
    const response = {
      success: true, idempotency_key: 'original-receipt',
      inventory_movement: { id: 'movement-1' },
      product: { id: 'medicine-1' },
      batch: { id: 'batch-1', product_id: 'medicine-1' }
    };
    mocks.addInventoryEntry.mockResolvedValueOnce(response);
    mocks.applyCloudCatalog.mockRejectedValueOnce(Object.assign(new Error('Dexie projection failed'), {
      code: 'PRODUCT_CATALOG_INDEXEDDB_APPLY_FAILED'
    }));

    await expect(productSyncHandler.pushOperation(receiptOperation)).resolves.toMatchObject({
      success: true, cloudConfirmed: true, pending: true,
      localReconciliationPending: true, localProjectionStatus: 'reconciliation_pending',
      idempotency_key: 'original-receipt'
    });
    expect(mocks.markReceiptPending).toHaveBeenCalledWith('original-receipt', response, {
      beforeWrite: expect.any(Function)
    });
    expect(mocks.markReceiptSynced).not.toHaveBeenCalled();
  });

  it('does not reapply a confirmed receipt after its context changed after the RPC', async () => {
    const response = {
      success: true, idempotency_key: 'original-receipt',
      clientLocalReconciliationPending: true,
      clientIdempotencyKey: 'original-receipt',
      inventory_movement: { id: 'movement-2' },
      product: { id: 'medicine-1' },
      batch: { id: 'batch-1', product_id: 'medicine-1' }
    };
    mocks.addInventoryEntry.mockResolvedValueOnce(response);

    await expect(productSyncHandler.pushOperation(receiptOperation)).resolves.toMatchObject({
      success: true, cloudConfirmed: true, localReconciliationPending: true,
      localProjectionStatus: 'context_changed'
    });
    expect(mocks.applyCloudCatalog).not.toHaveBeenCalled();
    expect(mocks.markReceiptPending).not.toHaveBeenCalled();
  });

  it('keeps a category ACK bound to the outbox mutation when the projection is deferred', async () => {
    const operation = {
      licenseKey: 'CUTOVER-HANDLER', entityType: SYNC_ENTITY_TYPES.CATEGORY,
      operation: SYNC_OPERATIONS.UPSERT, entityId: 'category-1', id: 'category-op-1',
      idempotencyKey: 'category-key-1', payload: { category: { id: 'category-1', name: 'Cloud' } }
    };
    const response = {
      success: true, idempotency_key: 'category-key-1',
      category: { id: 'category-1', name: 'Cloud', server_version: 2 }
    };
    mocks.upsertCategory.mockResolvedValueOnce(response);
    mocks.applyCloudCatalog.mockResolvedValueOnce({
      categories: 0, products: 0, batches: 0, rejected: [], deferredCatalog: 1,
      acknowledgement: { remoteConfirmed: true, projectionStatus: 'deferred', localReconciliationPending: true }
    });

    await expect(productSyncHandler.pushOperation(operation)).resolves.toMatchObject({
      success: true, cloudConfirmed: true, pending: true, localReconciliationPending: true
    });
    expect(mocks.applyCloudCatalog).toHaveBeenCalledWith(response, expect.objectContaining({
      acknowledgedOutbox: {
        id: 'category-op-1', licenseKey: 'CUTOVER-HANDLER', entityType: SYNC_ENTITY_TYPES.CATEGORY,
        entityId: 'category-1', idempotencyKey: 'category-key-1', result: response
      }
    }));
  });

  it('recovers a rejected legacy receipt using the original operation and current server catalog', async () => {
    const response = { success: true, idempotency_key: 'original-receipt', receipt_outcome: 'rejected',
      product: { id: 'medicine-1', stock: 8, server_version: 9 }, batches: [] };
    mocks.addInventoryEntry.mockResolvedValueOnce(response);
    await expect(productSyncHandler.pushOperation({
      ...receiptOperation, payload: { entry: receiptOperation.payload.entry }
    })).resolves.toEqual(response);
    expect(mocks.addInventoryEntry).toHaveBeenCalledWith(expect.objectContaining({
      verifyLegacyPharmacyReceipt: true, idempotencyKey: 'original-receipt'
    }));
    expect(mocks.applyCloudCatalog).toHaveBeenCalledWith(response, expect.objectContaining({
      legacyReceipt: { productId: 'medicine-1', batchId: 'batch-1' },
      protectLocalChanges: true,
      acknowledgedMutationId: 'original-receipt',
      beforeWrite: expect.any(Function)
    }));
    expect(mocks.markReceiptSynced).toHaveBeenCalledWith('original-receipt', response, {
      beforeWrite: expect.any(Function)
    });
  });

  it('does not advance the catalog cursor after deferring a pending pharmacy receipt', async () => {
    mocks.pullCatalogChanges.mockResolvedValue({
      success: true, products: [{ id: 'medicine-1', stock: 10 }],
      batches: [], latestChangeSeq: 13, has_more: false
    });
    mocks.applyCloudCatalog.mockResolvedValue({
      categories: 0, products: 0, batches: 0, rejected: [], deferredInventory: 1
    });
    await expect(pullCatalogChanges('CUTOVER-HANDLER')).rejects.toMatchObject({
      code: 'PHARMACY_INVENTORY_CATALOG_DEFERRED'
    });
    expect(mocks.setMeta).not.toHaveBeenCalled();
  });

  it('runs confirmed projection reconciliation before the incremental pull without replaying a mutation', async () => {
    mocks.reconcileConfirmedOutboxProjections.mockResolvedValueOnce({
      success: true, reconciled: 1, pending: 0
    });
    mocks.pullCatalogChanges.mockResolvedValueOnce({
      success: true, categories: [], products: [], batches: [], latestChangeSeq: 13, has_more: false
    });
    mocks.applyCloudCatalog.mockResolvedValueOnce({
      categories: 0, activeIngredients: 0, products: 0, batches: 0, rejected: []
    });

    await expect(pullCatalogChanges('CUTOVER-HANDLER')).resolves.toMatchObject({
      success: true, reconciledProjections: 1, latestChangeSeq: 13, syncDeferred: false
    });

    expect(mocks.reconcileConfirmedOutboxProjections).toHaveBeenCalledWith(expect.objectContaining({
      licenseKey: 'CUTOVER-HANDLER',
      actorHandle: expect.objectContaining({ dataAuthorityMode: 'cloud', dataAuthorityLicenseKey: 'CUTOVER-HANDLER' }),
      assertContextCurrent: expect.any(Function)
    }));
    expect(mocks.advanceMeta).toHaveBeenCalled();
    expect(mocks.upsertProduct).not.toHaveBeenCalled();
    expect(mocks.addInventoryEntry).not.toHaveBeenCalled();
    expect(mocks.upsertCategory).not.toHaveBeenCalled();
  });

  it('keeps an unresolved receipt visible while advancing unrelated safe catalog pages', async () => {
    mocks.reconcileConfirmedOutboxProjections.mockResolvedValueOnce({
      success: false, reconciled: 0, pending: 1
    });
    mocks.pullCatalogChanges.mockResolvedValueOnce({
      success: true, categories: [], products: [], batches: [], latestChangeSeq: 14, has_more: false
    });
    mocks.applyCloudCatalog.mockResolvedValueOnce({
      categories: 0, activeIngredients: 0, products: 0, batches: 0, rejected: []
    });

    await expect(pullCatalogChanges('CUTOVER-HANDLER')).resolves.toMatchObject({
      success: true, latestChangeSeq: 14, syncDeferred: true
    });

    expect(mocks.advanceMeta).toHaveBeenCalled();
    expect(mocks.upsertProduct).not.toHaveBeenCalled();
    expect(mocks.addInventoryEntry).not.toHaveBeenCalled();
  });

  it('replays a historical product row without inventing or persisting current actor provenance', async () => {
    const response = { success: true, product: { id: 'legacy-product' } };
    mocks.getProductInventoryMutationRequirements.mockReturnValue(['products']);
    mocks.upsertProduct.mockResolvedValue(response);

    await expect(productSyncHandler.pushOperation({
      licenseKey: 'CUTOVER-HANDLER',
      entityType: SYNC_ENTITY_TYPES.PRODUCT,
      operation: SYNC_OPERATIONS.UPDATE,
      entityId: 'legacy-product',
      id: 'legacy-product-operation',
      idempotencyKey: 'legacy-product-operation',
      payload: { product: { id: 'legacy-product', name: 'Legacy' } }
    })).resolves.toEqual(response);

    expect(mocks.assertProductInventoryOperationActorCurrent).not.toHaveBeenCalled();
    expect(mocks.captureProductInventoryMutation).toHaveBeenCalledOnce();
    expect(mocks.upsertProduct).toHaveBeenCalledWith(expect.objectContaining({
      actorHandle: expect.objectContaining({ dataAuthorityMode: 'cloud', dataAuthorityLicenseKey: 'CUTOVER-HANDLER' })
    }));
  });

  it('holds an explicit actor-bound product row when its origin is unresolved', async () => {
    mocks.getProductInventoryMutationRequirements.mockReturnValue(['products']);
    const actorError = Object.assign(new Error('ACTOR_CONTEXT_STALE'), { code: 'ACTOR_CONTEXT_STALE' });
    mocks.assertProductInventoryOperationActorCurrent.mockImplementationOnce(() => {
      throw actorError;
    });

    const result = await productSyncHandler.pushOperation({
      licenseKey: 'CUTOVER-HANDLER',
      entityType: SYNC_ENTITY_TYPES.PRODUCT,
      operation: SYNC_OPERATIONS.UPDATE,
      entityId: 'actor-bound-product',
      id: 'actor-bound-product-operation',
      idempotencyKey: 'actor-bound-product-operation',
      actorSensitivity: 'actor_bound',
      actorOwnershipStatus: 'legacy_unresolved',
      payload: { product: { id: 'actor-bound-product', name: 'Held' } }
    });

    expect(result).toMatchObject({
      success: false,
      conflict: { code: 'ACTOR_CONTEXT_STALE' }
    });
    expect(mocks.upsertProduct).not.toHaveBeenCalled();
    expect(mocks.saveConflict).toHaveBeenCalledWith(expect.objectContaining({
      response: expect.objectContaining({ code: 'ACTOR_CONTEXT_STALE' })
    }));
  });

  it('does not double-submit recovery when migration already returned its recovery result', async () => {
    await expect(productSyncHandler.onStart({
      licenseKey: 'CUTOVER-HANDLER',
      reason: 'manual',
      force: true
    })).resolves.toMatchObject({
      success: true,
      recovery: { recovered: 1 }
    });

    expect(mocks.runMigration).toHaveBeenCalledWith({
      licenseKey: 'CUTOVER-HANDLER', actorHandle: expect.objectContaining({ assertCurrent: expect.any(Function) })
    });
    expect(mocks.runRecovery).not.toHaveBeenCalled();
  });

  it.each(['route_demand', 'app_start', 'missing_local_product_cache', 'module_demand_products'])(
    'uses the same catalog recovery from the %s start path', async (reason) => {
      await expect(productSyncHandler.onStart({ licenseKey: 'CUTOVER-HANDLER', reason }))
        .resolves.toMatchObject({ success: true });
      expect(mocks.runMigration).toHaveBeenCalledWith({
        licenseKey: 'CUTOVER-HANDLER', actorHandle: expect.objectContaining({ assertCurrent: expect.any(Function) })
      });
    }
  );

  it('keeps a stale outbox mutation OCC-conflicted instead of applying cloud state locally', async () => {
    const response = {
      success: false,
      code: 'VERSION_CONFLICT',
      message: 'Cloud version advanced.',
      server_version: 6,
      product: { id: 'product-stale', server_version: 6 }
    };
    mocks.upsertProduct.mockResolvedValue(response);

    const result = await productSyncHandler.pushOperation({
      licenseKey: 'CUTOVER-HANDLER',
      entityType: SYNC_ENTITY_TYPES.PRODUCT,
      operation: SYNC_OPERATIONS.UPDATE,
      entityId: 'product-stale',
      id: 'old-outbox-operation',
      idempotencyKey: 'old-outbox-operation',
      payload: {
        expectedVersion: 5,
        productId: 'product-stale',
        product: { id: 'product-stale', price: 20 }
      }
    });

    expect(result).toEqual({ conflict: response, success: false });
    expect(mocks.upsertProduct).toHaveBeenCalledWith(expect.objectContaining({ expectedVersion: 5 }));
    expect(mocks.saveConflict).toHaveBeenCalledWith(expect.objectContaining({
      operation: expect.objectContaining({ id: 'old-outbox-operation' }),
      response,
      source: 'productSyncHandler.pushOperation'
    }));
    expect(mocks.applyCloudCatalog).not.toHaveBeenCalled();
  });

  it('does not apply a successful replay from an old outbox key over a newer FREE mutation', async () => {
    const replayResponse = { success: true, product: { id: 'product-stale', name: 'Old response', server_version: 6 } };
    mocks.upsertProduct.mockResolvedValue(replayResponse);
    mocks.getCatalogRecordForSync
      .mockResolvedValueOnce({
        id: 'product-stale',
        serverVersion: 5,
        localMutationId: 'old-outbox-operation',
        syncStatus: 'pending'
      })
      .mockResolvedValueOnce({
        id: 'product-stale',
        serverVersion: 6,
        localMutationId: 'new-free-mutation',
        syncStatus: 'pending',
        isActive: false
      });

    const result = await productSyncHandler.pushOperation({
      licenseKey: 'CUTOVER-HANDLER',
      entityType: SYNC_ENTITY_TYPES.PRODUCT,
      operation: SYNC_OPERATIONS.UPDATE,
      entityId: 'product-stale',
      id: 'old-outbox-operation',
      idempotencyKey: 'old-outbox-operation',
      payload: {
        expectedVersion: 5,
        productId: 'product-stale',
        product: { id: 'product-stale', is_active: true }
      }
    });

    expect(result).toMatchObject({
      success: false,
      conflict: { code: 'STALE_LOCAL_MUTATION', stalePhase: 'post_rpc' }
    });
    expect(mocks.upsertProduct).toHaveBeenCalledTimes(1);
    expect(mocks.applyCloudCatalog).not.toHaveBeenCalled();
    expect(mocks.saveConflict).toHaveBeenCalledWith(expect.objectContaining({
      operation: expect.objectContaining({ id: 'old-outbox-operation' }),
      response: expect.objectContaining({ code: 'STALE_LOCAL_MUTATION' })
    }));
  });

  it('blocks a stale product before invoking the remote RPC', async () => {
    mocks.getCatalogRecordForSync.mockResolvedValue({
      id: 'product-preflight-stale',
      serverVersion: 7,
      localMutationId: 'new-free-mutation',
      syncStatus: 'pending'
    });

    const result = await productSyncHandler.pushOperation({
      licenseKey: 'CUTOVER-HANDLER',
      entityType: SYNC_ENTITY_TYPES.PRODUCT,
      operation: SYNC_OPERATIONS.CREATE,
      entityId: 'product-preflight-stale',
      id: 'old-outbox-operation',
      idempotencyKey: 'old-outbox-operation',
      payload: { product: { id: 'product-preflight-stale', name: 'Old' } }
    });

    expect(result).toMatchObject({
      success: false,
      conflict: { code: 'STALE_LOCAL_MUTATION', stalePhase: 'pre_rpc' }
    });
    expect(mocks.upsertProduct).not.toHaveBeenCalled();
    expect(mocks.applyCloudCatalog).not.toHaveBeenCalled();
  });

  it('keeps the old UPDATE OCC stale guard intact when the server version is newer', async () => {
    mocks.getCatalogRecordForSync.mockResolvedValue({
      id: 'product-occ-stale',
      serverVersion: 6,
      syncStatus: 'synced',
      pendingOperationId: null,
      localMutationId: null
    });

    const result = await productSyncHandler.pushOperation({
      licenseKey: 'CUTOVER-HANDLER',
      entityType: SYNC_ENTITY_TYPES.PRODUCT,
      operation: SYNC_OPERATIONS.UPDATE,
      entityId: 'product-occ-stale',
      id: 'old-update-k',
      idempotencyKey: 'old-update-k',
      payload: {
        expectedVersion: 5,
        productId: 'product-occ-stale',
        product: { id: 'product-occ-stale', name: 'Old update' }
      }
    });

    expect(result).toMatchObject({ success: false, conflict: { code: 'STALE_LOCAL_MUTATION', stalePhase: 'pre_rpc' } });
    expect(mocks.upsertProduct).not.toHaveBeenCalled();
  });

  it('allows a same-operation product retry when the local mutation is still K', async () => {
    const response = { success: true, product: { id: 'product-retry', name: 'Retry' } };
    mocks.getCatalogRecordForSync.mockResolvedValue({
      id: 'product-retry',
      localMutationId: 'operation-k',
      pendingOperationId: 'operation-k',
      syncStatus: 'pending'
    });
    mocks.upsertProduct.mockResolvedValue(response);

    await expect(productSyncHandler.pushOperation({
      licenseKey: 'CUTOVER-HANDLER',
      entityType: SYNC_ENTITY_TYPES.PRODUCT,
      operation: SYNC_OPERATIONS.CREATE,
      entityId: 'product-retry',
      id: 'operation-id',
      idempotencyKey: 'operation-k',
      payload: { product: { id: 'product-retry', name: 'Retry' } }
    })).resolves.toEqual(response);

    expect(mocks.upsertProduct).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: 'operation-k' }));
    expect(mocks.applyCloudCatalog).toHaveBeenCalledWith(response, expect.objectContaining({
      protectLocalChanges: true, acknowledgedMutationId: 'operation-k', beforeWrite: expect.any(Function)
    }));
  });

  it('holds a product outbox operation when Cloud does not confirm its selected category', async () => {
    const response = { success: true, product: { id: 'product-category', category_id: null } };
    mocks.pullCatalogSnapshot.mockResolvedValueOnce({
      ...snapshotPage(), categories: [{ id: 'category-qa', is_active: true }], has_more: false
    });
    mocks.upsertProduct.mockResolvedValue(response);

    await expect(productSyncHandler.pushOperation({
      licenseKey: 'CUTOVER-HANDLER',
      entityType: SYNC_ENTITY_TYPES.PRODUCT,
      operation: SYNC_OPERATIONS.UPSERT,
      entityId: 'product-category',
      id: 'product-category-operation',
      idempotencyKey: 'product-category-operation',
      payload: { product: { id: 'product-category', category_id: 'category-qa' } }
    })).rejects.toMatchObject({ code: 'PRODUCT_CATEGORY_NOT_CONFIRMED' });

    expect(mocks.upsertProduct).toHaveBeenCalledOnce();
    expect(mocks.applyCloudCatalog).not.toHaveBeenCalled();
  });

  it('allows a same-operation retry when the local mutation matches operation.id', async () => {
    const response = { success: true, product: { id: 'product-id-fallback', name: 'Retry' } };
    mocks.getCatalogRecordForSync.mockResolvedValue({
      id: 'product-id-fallback',
      localMutationId: 'operation-id-fallback',
      pendingOperationId: 'operation-id-fallback',
      syncStatus: 'pending'
    });
    mocks.upsertProduct.mockResolvedValue(response);

    await expect(productSyncHandler.pushOperation({
      licenseKey: 'CUTOVER-HANDLER',
      entityType: SYNC_ENTITY_TYPES.PRODUCT,
      operation: SYNC_OPERATIONS.CREATE,
      entityId: 'product-id-fallback',
      id: 'operation-id-fallback',
      idempotencyKey: 'different-idempotency-key',
      payload: { product: { id: 'product-id-fallback', name: 'Retry' } }
    })).resolves.toEqual(response);

    expect(mocks.upsertProduct).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: 'category',
      entityType: SYNC_ENTITY_TYPES.CATEGORY,
      operation: SYNC_OPERATIONS.UPDATE,
      entityId: 'category-preflight-stale',
      payload: { category: { id: 'category-preflight-stale', name: 'Old' } },
      rpc: 'upsertCategory'
    },
    {
      label: 'batch',
      entityType: SYNC_ENTITY_TYPES.PRODUCT_BATCH,
      operation: SYNC_OPERATIONS.UPDATE,
      entityId: 'batch-preflight-stale',
      payload: { batch: { id: 'batch-preflight-stale', product_id: 'product-1' } },
      rpc: 'upsertProductBatch'
    }
  ])('blocks a stale $label before invoking its remote RPC', async ({ entityType, operation, entityId, payload, rpc }) => {
    mocks.getCatalogRecordForSync.mockResolvedValue({
      id: entityId,
      localMutationId: 'new-free-mutation',
      syncStatus: 'pending'
    });

    const result = await productSyncHandler.pushOperation({
      licenseKey: 'CUTOVER-HANDLER',
      entityType,
      operation,
      entityId,
      id: 'old-outbox-operation',
      idempotencyKey: 'old-outbox-operation',
      payload
    });

    expect(result).toMatchObject({ success: false, conflict: { code: 'STALE_LOCAL_MUTATION', stalePhase: 'pre_rpc' } });
    expect(mocks[rpc]).not.toHaveBeenCalled();
    expect(mocks.applyCloudCatalog).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'category CREATE',
      entityType: SYNC_ENTITY_TYPES.CATEGORY,
      entityId: 'category-recovered',
      payload: { category: { id: 'category-recovered', name: 'Old category' } },
      rpc: 'upsertCategory'
    },
    {
      label: 'batch CREATE',
      entityType: SYNC_ENTITY_TYPES.PRODUCT_BATCH,
      entityId: 'batch-recovered',
      payload: { batch: { id: 'batch-recovered', product_id: 'product-1' } },
      rpc: 'upsertProductBatch'
    }
  ])('blocks a never-sent stale $label after newer recovery', async ({ entityType, entityId, payload, rpc }) => {
    mocks.getCatalogRecordForSync.mockResolvedValue({
      id: entityId,
      serverVersion: 7,
      syncStatus: 'synced',
      pendingOperationId: null,
      localMutationId: null
    });

    const result = await productSyncHandler.pushOperation({
      licenseKey: 'CUTOVER-HANDLER',
      entityType,
      operation: SYNC_OPERATIONS.CREATE,
      entityId,
      id: 'old-create-k',
      idempotencyKey: 'old-create-k',
      payload
    });

    expect(result).toMatchObject({ success: false, conflict: { code: 'STALE_LOCAL_MUTATION', stalePhase: 'pre_rpc' } });
    expect(mocks[rpc]).not.toHaveBeenCalled();
    expect(mocks.applyCloudCatalog).not.toHaveBeenCalled();
  });

  it('does not apply an old CREATE response after recovery has already produced a synced server-backed record', async () => {
    const response = { success: true, product: { id: 'product-recovered', name: 'Old response', server_version: 4 } };
    mocks.getCatalogRecordForSync.mockResolvedValue({
      id: 'product-recovered',
      serverVersion: 7,
      syncStatus: 'synced',
      pendingOperationId: null,
      localMutationId: null,
      name: 'New FREE value'
    });
    mocks.upsertProduct.mockResolvedValue(response);

    const result = await productSyncHandler.pushOperation({
      licenseKey: 'CUTOVER-HANDLER',
      entityType: SYNC_ENTITY_TYPES.PRODUCT,
      operation: SYNC_OPERATIONS.CREATE,
      entityId: 'product-recovered',
      id: 'old-create-operation',
      idempotencyKey: 'old-create-operation',
      payload: { product: { id: 'product-recovered', name: 'Old value' } }
    });

    expect(result).toMatchObject({ success: false, conflict: { code: 'STALE_LOCAL_MUTATION', stalePhase: 'pre_rpc' } });
    expect(mocks.upsertProduct).not.toHaveBeenCalled();
    expect(mocks.applyCloudCatalog).not.toHaveBeenCalled();
  });

  it('blocks an old UPSERT after newer recovery before invoking the product RPC', async () => {
    mocks.getCatalogRecordForSync.mockResolvedValue({
      id: 'product-upsert-recovered',
      serverVersion: 7,
      syncStatus: 'synced',
      pendingOperationId: null,
      localMutationId: null
    });

    const result = await productSyncHandler.pushOperation({
      licenseKey: 'CUTOVER-HANDLER',
      entityType: SYNC_ENTITY_TYPES.PRODUCT,
      operation: SYNC_OPERATIONS.UPSERT,
      entityId: 'product-upsert-recovered',
      id: 'old-upsert-k',
      idempotencyKey: 'old-upsert-k',
      payload: { product: { id: 'product-upsert-recovered', name: 'Old upsert' } }
    });

    expect(result).toMatchObject({ success: false, conflict: { code: 'STALE_LOCAL_MUTATION', stalePhase: 'pre_rpc' } });
    expect(mocks.upsertProduct).not.toHaveBeenCalled();
  });

  it('allows a legitimate first-time CREATE retry while its local mutation still corresponds to K', async () => {
    const response = { success: true, product: { id: 'product-first-create', name: 'First create' } };
    mocks.getCatalogRecordForSync.mockResolvedValue({
      id: 'product-first-create',
      serverVersion: null,
      syncStatus: 'pending',
      localMutationId: 'create-k',
      pendingOperationId: 'create-k'
    });
    mocks.upsertProduct.mockResolvedValue(response);

    await expect(productSyncHandler.pushOperation({
      licenseKey: 'CUTOVER-HANDLER',
      entityType: SYNC_ENTITY_TYPES.PRODUCT,
      operation: SYNC_OPERATIONS.CREATE,
      entityId: 'product-first-create',
      id: 'create-operation-id',
      idempotencyKey: 'create-k',
      payload: { product: { id: 'product-first-create', name: 'First create' } }
    })).resolves.toEqual(response);

    expect(mocks.upsertProduct).toHaveBeenCalledTimes(1);
    expect(mocks.applyCloudCatalog).toHaveBeenCalledWith(response, expect.objectContaining({
      protectLocalChanges: true, acknowledgedMutationId: 'create-k', beforeWrite: expect.any(Function)
    }));
  });

  it('allows a valid DELETE retry for the current local mutation', async () => {
    const response = { success: true, product: { id: 'product-delete-retry', is_active: false, server_version: 8 } };
    mocks.getCatalogRecordForSync.mockResolvedValue({
      id: 'product-delete-retry',
      serverVersion: 7,
      syncStatus: 'pending',
      localMutationId: 'delete-k',
      deletionPending: true
    });
    mocks.deleteProduct.mockResolvedValue(response);

    await expect(productSyncHandler.pushOperation({
      licenseKey: 'CUTOVER-HANDLER',
      entityType: SYNC_ENTITY_TYPES.PRODUCT,
      operation: SYNC_OPERATIONS.DELETE,
      entityId: 'product-delete-retry',
      id: 'delete-operation-id',
      idempotencyKey: 'delete-k',
      payload: { productId: 'product-delete-retry', expectedVersion: 7 }
    })).resolves.toEqual(response);

    expect(mocks.deleteProduct).toHaveBeenCalledWith(expect.objectContaining({
      expectedVersion: 7,
      idempotencyKey: 'delete-k'
    }));
    expect(mocks.applyCloudCatalog).toHaveBeenCalledWith(response, expect.objectContaining({
      protectLocalChanges: true, acknowledgedMutationId: 'delete-k', beforeWrite: expect.any(Function)
    }));
  });

  it('does not replay an old upsert after a newer FREE delete intent', async () => {
    mocks.getCatalogRecordForSync.mockResolvedValue({
      id: 'product-free-delete',
      serverVersion: 8,
      syncStatus: 'pending',
      localMutationId: 'new-free-delete',
      deletedAt: '2026-08-15T00:00:00.000Z',
      deletionPending: true
    });

    const result = await productSyncHandler.pushOperation({
      licenseKey: 'CUTOVER-HANDLER',
      entityType: SYNC_ENTITY_TYPES.PRODUCT,
      operation: SYNC_OPERATIONS.UPSERT,
      entityId: 'product-free-delete',
      id: 'old-upsert-operation',
      idempotencyKey: 'old-upsert-operation',
      payload: { product: { id: 'product-free-delete', name: 'Old upsert' } }
    });

    expect(result).toMatchObject({ success: false, conflict: { code: 'STALE_LOCAL_MUTATION', stalePhase: 'pre_rpc' } });
    expect(mocks.upsertProduct).not.toHaveBeenCalled();
    expect(mocks.applyCloudCatalog).not.toHaveBeenCalled();
  });
});
