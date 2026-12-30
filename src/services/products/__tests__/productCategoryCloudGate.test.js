import { beforeEach, describe, expect, it, vi } from 'vitest';

const snapshotPage = (rows = {}) => ({
  success: true, snapshot_contract: 'keyset_reference_v1', snapshot_contract_version: 1,
  snapshot_reference_change_seq: 8, safe_change_seq: 8, sync_deferred: false,
  categories: [], products: [], batches: [], limit: 500,
  has_more: false, snapshot_complete: true, next_page_cursor: null, ...rows
});

const mocks = vi.hoisted(() => ({
  pullCatalogSnapshot: vi.fn(),
  getCategoryById: vi.fn(),
  getDeletedCategoryById: vi.fn(),
  getOperation: vi.fn(),
  listOperationsForEntity: vi.fn(),
  markSynced: vi.fn(),
  assertOperationActorCurrent: vi.fn(),
  assertContextCurrent: vi.fn(),
  upsertCategory: vi.fn(),
  applyCloudCategory: vi.fn(),
  reconcileConfirmedOutboxProjection: vi.fn()
}));

vi.mock('../../auth/actorRuntimeController', () => ({
  actorRuntimeController: { capture: () => ({ assertCurrent() {} }) }
}));

vi.mock('../productCloudRepository', () => ({
  productCloudRepository: {
    negotiateSnapshotProtocol: async () => ({ supported: true }),
    pullCatalogSnapshot: mocks.pullCatalogSnapshot,
    upsertCategory: mocks.upsertCategory
  }
}));
vi.mock('../productLocalRepository', () => ({
  productLocalRepository: {
    getCategoryById: mocks.getCategoryById,
    getDeletedCategoryById: mocks.getDeletedCategoryById,
    applyCloudCategory: mocks.applyCloudCategory
  }
}));
vi.mock('../../sync/syncOutboxService', () => ({
  syncOutboxService: {
    getOperation: mocks.getOperation,
    listOperationsForEntity: mocks.listOperationsForEntity,
    markSynced: mocks.markSynced
  }
}));
vi.mock('../productConfirmedProjectionReconciliation', () => ({ productConfirmedProjectionReconciliation: {
  reconcileConfirmedOutboxProjection: mocks.reconcileConfirmedOutboxProjection
} }));
vi.mock('../../auth/productInventoryAuthority', () => ({
  assertProductInventoryOperationActorCurrent: mocks.assertOperationActorCurrent
}));

import {
  ensureCloudProductCategory,
  getProductCloudConfirmationError,
  recoverLocalCategoryInCloud
} from '../productCategoryCloudGate';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pullCatalogSnapshot.mockResolvedValue({
    ...snapshotPage(),
    categories: [],
    has_more: false
  });
  mocks.getCategoryById.mockResolvedValue(null);
  mocks.getDeletedCategoryById.mockResolvedValue(null);
  mocks.getOperation.mockResolvedValue(null);
  mocks.listOperationsForEntity.mockResolvedValue([]);
  mocks.markSynced.mockResolvedValue(undefined);
  mocks.assertOperationActorCurrent.mockReturnValue(undefined);
  mocks.assertContextCurrent.mockResolvedValue(undefined);
  mocks.upsertCategory.mockResolvedValue({ success: true, category: { id: 'cat-qa', is_active: true } });
  mocks.applyCloudCategory.mockImplementation(async (category, { beforeWrite } = {}) => {
    if (beforeWrite) await beforeWrite();
    return category;
  });
  mocks.reconcileConfirmedOutboxProjection.mockResolvedValue({ status: 'resolved', projectionStatus: 'applied' });
});

const ensureCategory = (args) => ensureCloudProductCategory({
  ...args,
  assertContextCurrent: args.assertContextCurrent || mocks.assertContextCurrent
});
const recoverCategory = (args) => recoverLocalCategoryInCloud({
  ...args,
  assertContextCurrent: args.assertContextCurrent || mocks.assertContextCurrent
});

describe('product category Cloud gate', () => {
  it('accepts only a category found in the active tenant catalog', async () => {
    const category = { id: 'cat-qa', is_active: true };
    mocks.pullCatalogSnapshot.mockResolvedValueOnce({ ...snapshotPage(), categories: [category], has_more: false });

    await expect(ensureCategory({ licenseKey: 'qa-license', categoryId: 'cat-qa' }))
      .resolves.toEqual({ success: true, category });
    expect(mocks.pullCatalogSnapshot).toHaveBeenCalledWith(expect.objectContaining({
      licenseKey: 'qa-license', snapshotReferenceChangeSeq: null, pageCursor: null, limit: 500
    }));
    expect(mocks.getCategoryById).toHaveBeenCalledWith('cat-qa');
  });

  it('reconciles a Cloud-confirmed category from its current projection without replaying the mutation', async () => {
    const category = { id: 'cat-reconcile', is_active: true, name: 'Cloud category', server_version: 4 };
    const operation = {
      id: 'category-reconcile-op', idempotencyKey: 'category-reconcile-key', licenseKey: 'qa-license',
      entityType: 'category', operation: 'upsert', entityId: category.id, status: 'synced',
      remoteConfirmed: true, localReconciliationPending: true,
      result: { success: true, idempotency_key: 'category-reconcile-key', category: { id: category.id, server_version: 3 } }
    };
    mocks.pullCatalogSnapshot.mockResolvedValueOnce({ ...snapshotPage(), categories: [category] });
    mocks.getCategoryById.mockResolvedValueOnce({
      id: category.id, name: 'Local pending category', syncStatus: 'pending',
      pendingOperationId: operation.id, localMutationId: operation.idempotencyKey
    });
    mocks.getOperation.mockResolvedValueOnce(operation);

    await expect(ensureCategory({ licenseKey: 'qa-license', categoryId: category.id }))
      .resolves.toEqual({ success: true, category });

    expect(mocks.reconcileConfirmedOutboxProjection).toHaveBeenCalledWith(expect.objectContaining({
      licenseKey: 'qa-license', operation, cloudCatalog: { categories: [category] }
    }));
    expect(mocks.upsertCategory).not.toHaveBeenCalled();
    expect(mocks.applyCloudCategory).not.toHaveBeenCalled();
    expect(mocks.markSynced).not.toHaveBeenCalled();
  });

  it('does not return a remote category as applied when local reconciliation remains pending', async () => {
    const category = { id: 'cat-reconcile-pending', is_active: true, name: 'Cloud category', server_version: 4 };
    const operation = {
      id: 'category-reconcile-pending-op', idempotencyKey: 'category-reconcile-pending-key',
      licenseKey: 'qa-license', entityType: 'category', operation: 'upsert',
      entityId: category.id, status: 'synced', remoteConfirmed: true, localReconciliationPending: true,
      result: {
        success: true, idempotency_key: 'category-reconcile-pending-key',
        category: { id: category.id, server_version: 3 }
      }
    };
    mocks.pullCatalogSnapshot.mockResolvedValueOnce({ ...snapshotPage(), categories: [category] });
    mocks.getCategoryById.mockResolvedValueOnce({
      id: category.id, name: 'Local pending category', syncStatus: 'pending',
      pendingOperationId: operation.id, localMutationId: operation.idempotencyKey
    });
    mocks.getOperation.mockResolvedValueOnce(operation);
    mocks.reconcileConfirmedOutboxProjection.mockResolvedValueOnce({
      status: 'pending', reason: 'newer_local_operation'
    });

    await expect(ensureCategory({ licenseKey: 'qa-license', categoryId: category.id }))
      .rejects.toMatchObject({
        code: 'PRODUCT_CATEGORY_PROJECTION_RECONCILIATION_PENDING', cloudConfirmed: true
      });
    expect(mocks.upsertCategory).not.toHaveBeenCalled();
    expect(mocks.markSynced).not.toHaveBeenCalled();
  });

  it('keeps a category protected when its stored confirmation receipt cannot be verified', async () => {
    const category = { id: 'cat-unverified', is_active: true, name: 'Cloud category', server_version: 4 };
    mocks.pullCatalogSnapshot.mockResolvedValueOnce({ ...snapshotPage(), categories: [category] });
    mocks.getCategoryById.mockResolvedValueOnce({
      id: category.id, name: 'Local pending category', syncStatus: 'pending',
      pendingOperationId: 'category-unverified-op', localMutationId: 'category-unverified-key'
    });
    mocks.getOperation.mockResolvedValueOnce({
      id: 'category-unverified-op', idempotencyKey: 'category-unverified-key', licenseKey: 'qa-license',
      entityType: 'category', operation: 'upsert', entityId: category.id, status: 'synced',
      remoteConfirmed: true, localReconciliationPending: true,
      result: { success: true, category: { id: category.id } }
    });

    await expect(ensureCategory({ licenseKey: 'qa-license', categoryId: category.id }))
      .rejects.toMatchObject({ code: 'PRODUCT_CATEGORY_RECEIPT_UNVERIFIED' });

    expect(mocks.reconcileConfirmedOutboxProjection).not.toHaveBeenCalled();
    expect(mocks.upsertCategory).not.toHaveBeenCalled();
    expect(mocks.applyCloudCategory).not.toHaveBeenCalled();
  });

  it('confirms an exact pending category operation for the same tenant before product save', async () => {
    const category = { id: 'cat-qa', is_active: true, name: 'Generales QA' };
    const operation = {
      id: 'category-operation',
      idempotencyKey: 'category-operation',
      licenseKey: 'qa-license',
      entityType: 'category',
      operation: 'upsert',
      entityId: 'cat-qa',
      status: 'pending',
      payload: { category, expectedVersion: null }
    };
    mocks.getCategoryById.mockResolvedValueOnce({
      ...category,
      syncStatus: 'pending',
      pendingOperationId: 'category-operation'
    });
    mocks.getOperation.mockResolvedValueOnce(operation);
    mocks.listOperationsForEntity.mockResolvedValueOnce([operation]);

    await expect(ensureCategory({
      licenseKey: 'qa-license', categoryId: 'cat-qa', actorHandle: { actorId: 'staff-1' }
    })).resolves.toMatchObject({ success: true, category: { id: 'cat-qa' } });

    expect(mocks.getOperation).toHaveBeenCalledWith('category-operation', { licenseKey: 'qa-license' });
    expect(mocks.upsertCategory).toHaveBeenCalledWith(expect.objectContaining({
      licenseKey: 'qa-license', category, idempotencyKey: 'category-operation', actorHandle: { actorId: 'staff-1' }
    }));
    expect(mocks.applyCloudCategory).toHaveBeenCalledWith(
      { id: 'cat-qa', is_active: true },
      expect.objectContaining({
        beforeWrite: expect.any(Function), acknowledgedMutationId: 'category-operation',
        protectLocalChanges: true
      })
    );
    expect(mocks.applyCloudCategory).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'cat-qa' }),
      expect.objectContaining({
        acknowledgedOutbox: expect.objectContaining({
          id: 'category-operation', idempotencyKey: 'category-operation',
          licenseKey: 'qa-license', entityType: 'category', entityId: 'cat-qa',
          result: expect.objectContaining({ success: true })
        })
      })
    );
    expect(mocks.markSynced).not.toHaveBeenCalled();
    expect(mocks.assertContextCurrent).toHaveBeenCalled();
  });

  it('offers explicit recovery for an active local category with no outbox operation', async () => {
    mocks.getCategoryById.mockResolvedValueOnce({ id: 'cat-stale', name: 'Stale', syncStatus: 'synced', serverVersion: 2 });

    await expect(ensureCategory({ licenseKey: 'qa-license', categoryId: 'cat-stale' }))
      .rejects.toMatchObject({
        code: 'PRODUCT_CATEGORY_RECOVERY_REQUIRED',
        category: { id: 'cat-stale', name: 'Stale' }
      });
    expect(mocks.upsertCategory).not.toHaveBeenCalled();
  });

  it('does not offer recovery when the category outbox cannot be verified for the active tenant', async () => {
    mocks.getCategoryById.mockResolvedValueOnce({
      id: 'cat-other', name: 'Otra tienda', isActive: true, syncStatus: 'pending', pendingOperationId: 'other-tenant-operation'
    });
    mocks.listOperationsForEntity.mockRejectedValueOnce(Object.assign(new Error('OUTBOX_TENANT_MISMATCH'), { code: 'OUTBOX_TENANT_MISMATCH' }));

    await expect(ensureCategory({ licenseKey: 'qa-license', categoryId: 'cat-other' }))
      .rejects.toMatchObject({ code: 'PRODUCT_CATEGORY_TENANT_UNVERIFIED' });
    expect(mocks.getOperation).not.toHaveBeenCalled();
    expect(mocks.upsertCategory).not.toHaveBeenCalled();
  });

  it('checks the original Staff actor before replaying a pending category write', async () => {
    mocks.getCategoryById.mockResolvedValueOnce({
      id: 'cat-qa', name: 'Generales QA', isActive: true, syncStatus: 'pending', pendingOperationId: 'category-operation'
    });
    mocks.getOperation.mockResolvedValueOnce({
      id: 'category-operation', licenseKey: 'qa-license', actorSensitivity: 'actor_bound',
      entityType: 'category', operation: 'upsert', entityId: 'cat-qa', status: 'pending',
      payload: { category: { id: 'cat-qa', name: 'Generales QA', is_active: true } }
    });
    mocks.listOperationsForEntity.mockResolvedValueOnce([{
      id: 'category-operation', entityType: 'category', operation: 'upsert', entityId: 'cat-qa', status: 'pending'
    }]);
    mocks.assertOperationActorCurrent.mockImplementationOnce(() => {
      throw Object.assign(new Error('ACTOR_PERMISSION_DENIED'), { code: 'ACTOR_PERMISSION_DENIED' });
    });

    await expect(ensureCategory({ licenseKey: 'qa-license', categoryId: 'cat-qa' }))
      .rejects.toMatchObject({ code: 'ACTOR_PERMISSION_DENIED' });
    expect(mocks.upsertCategory).not.toHaveBeenCalled();
  });

  it('does not mark a pending category synced or project it after its actor changes', async () => {
    let actorCurrent = true;
    const assertContextCurrent = vi.fn(() => {
      if (!actorCurrent) {
        throw Object.assign(new Error('actor context changed'), {
          code: 'PRODUCT_CATEGORY_RECOVERY_CONTEXT_CHANGED'
        });
      }
    });
    const category = { id: 'cat-pending-revoked', name: 'Generales QA', is_active: true };
    mocks.getCategoryById.mockResolvedValueOnce({
      ...category, isActive: true, syncStatus: 'pending', pendingOperationId: 'pending-category-op'
    });
    const operation = {
      id: 'pending-category-op', idempotencyKey: 'pending-category-op', licenseKey: 'qa-license',
      entityType: 'category', operation: 'upsert', entityId: category.id, status: 'pending',
      payload: { category, expectedVersion: 0 }
    };
    mocks.getOperation.mockResolvedValueOnce(operation);
    mocks.listOperationsForEntity.mockResolvedValueOnce([operation]);
    mocks.upsertCategory.mockImplementationOnce(async () => {
      actorCurrent = false;
      return { success: true, category };
    });

    await expect(ensureCategory({
      licenseKey: 'qa-license', categoryId: category.id, assertContextCurrent
    })).rejects.toMatchObject({ code: 'PRODUCT_CATEGORY_RECOVERY_CONTEXT_CHANGED' });

    expect(mocks.upsertCategory).toHaveBeenCalledWith(expect.objectContaining({
      idempotencyKey: 'pending-category-op'
    }));
    expect(mocks.markSynced).not.toHaveBeenCalled();
    expect(mocks.applyCloudCategory).not.toHaveBeenCalled();
  });

  it('does not treat a partial product receipt as category confirmation', () => {
    expect(getProductCloudConfirmationError(
      { success: true, product: { id: 'product-1', price: 12 } },
      { id: 'product-1', category_id: 'cat-qa' }
    )).toMatchObject({ code: 'PRODUCT_CATEGORY_CONFIRMATION_MISSING' });
  });

  it('rejects a receipt that returned a different category than the submitted selection', () => {
    expect(getProductCloudConfirmationError(
      { success: true, product: { id: 'product-1', category_id: null } },
      { id: 'product-1', category_id: 'cat-qa' }
    )).toMatchObject({ code: 'PRODUCT_CATEGORY_NOT_CONFIRMED' });
  });

  it('recovers an inherited local category with its original ID and a create-only idempotency identity', async () => {
    const localCategory = {
      id: 'cat-legacy', name: 'Generales QA', color: '#123456', sortOrder: 4,
      isActive: true, createdAt: '2025-01-01T00:00:00.000Z'
    };
    mocks.getCategoryById.mockResolvedValueOnce(localCategory);
    mocks.pullCatalogSnapshot.mockResolvedValueOnce({ ...snapshotPage(), categories: [], has_more: false });
    mocks.upsertCategory.mockImplementationOnce(async ({ category, idempotencyKey }) => ({
      success: true,
      category: { ...category, is_active: true, server_version: 1 },
      idempotency_key: idempotencyKey
    }));

    await expect(recoverCategory({ licenseKey: 'qa-license', categoryId: 'cat-legacy' }))
      .resolves.toMatchObject({ id: 'cat-legacy', name: 'Generales QA', is_active: true });

    expect(mocks.upsertCategory).toHaveBeenCalledWith(expect.objectContaining({
      licenseKey: 'qa-license',
      category: expect.objectContaining({ id: 'cat-legacy', name: 'Generales QA', is_active: true }),
      expectedVersion: 0,
      idempotencyKey: 'product:category:recovery:cat-legacy'
    }));
    expect(mocks.applyCloudCategory).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'cat-legacy' }),
      expect.objectContaining({
        beforeWrite: expect.any(Function), protectLocalChanges: true,
        recoveryCategory: localCategory
      })
    );
    expect(mocks.assertContextCurrent).toHaveBeenCalled();
  });

  it('does not project a successful RPC after the actor changes', async () => {
    let actorCurrent = true;
    const assertContextCurrent = vi.fn(() => {
      if (!actorCurrent) {
        throw Object.assign(new Error('actor context changed'), {
          code: 'PRODUCT_CATEGORY_RECOVERY_CONTEXT_CHANGED'
        });
      }
    });
    const localCategory = { id: 'cat-after-rpc', name: 'Generales QA', isActive: true };
    mocks.getCategoryById.mockResolvedValueOnce(localCategory);
    mocks.pullCatalogSnapshot.mockResolvedValueOnce({ ...snapshotPage(), categories: [], has_more: false });
    mocks.upsertCategory.mockImplementationOnce(async ({ category, idempotencyKey }) => {
      actorCurrent = false;
      return {
        success: true,
        category: { ...category, is_active: true, server_version: 1 },
        idempotency_key: idempotencyKey
      };
    });

    await expect(recoverCategory({
      licenseKey: 'qa-license', categoryId: localCategory.id, assertContextCurrent
    })).rejects.toMatchObject({ code: 'PRODUCT_CATEGORY_RECOVERY_CONTEXT_CHANGED' });

    expect(mocks.upsertCategory).toHaveBeenCalledOnce();
    expect(mocks.applyCloudCategory).not.toHaveBeenCalled();
  });

  it('does not query or apply after a timeout when the actor changed before reconciliation', async () => {
    let actorCurrent = true;
    const assertContextCurrent = vi.fn(() => {
      if (!actorCurrent) {
        throw Object.assign(new Error('actor context changed'), {
          code: 'PRODUCT_CATEGORY_RECOVERY_CONTEXT_CHANGED'
        });
      }
    });
    const localCategory = { id: 'cat-timeout-revoked', name: 'Higiene QA', isActive: true };
    mocks.getCategoryById.mockResolvedValueOnce(localCategory);
    mocks.pullCatalogSnapshot.mockResolvedValueOnce({ ...snapshotPage(), categories: [], has_more: false });
    mocks.upsertCategory.mockImplementationOnce(async () => {
      actorCurrent = false;
      const error = new Error('network timeout after commit');
      error.code = '57014';
      throw error;
    });

    await expect(recoverCategory({
      licenseKey: 'qa-license', categoryId: localCategory.id, assertContextCurrent
    })).rejects.toMatchObject({ code: 'PRODUCT_CATEGORY_RECOVERY_CONTEXT_CHANGED' });

    expect(mocks.pullCatalogSnapshot).toHaveBeenCalledOnce();
    expect(mocks.upsertCategory).toHaveBeenCalledOnce();
    expect(mocks.applyCloudCategory).not.toHaveBeenCalled();
  });

  it('never restores an ID that Cloud returns as deleted, including through explicit recovery', async () => {
    mocks.getCategoryById.mockResolvedValue({ id: 'cat-deleted', name: 'Medicamentos QA', isActive: true });
    mocks.pullCatalogSnapshot.mockResolvedValue({
      ...snapshotPage(),
      categories: [{ id: 'cat-deleted', name: 'Medicamentos QA', is_active: false, deleted_at: '2026-01-01T00:00:00Z' }],
      has_more: false
    });

    await expect(ensureCategory({ licenseKey: 'qa-license', categoryId: 'cat-deleted' }))
      .rejects.toMatchObject({ code: 'PRODUCT_CATEGORY_NOT_AVAILABLE' });
    await expect(recoverCategory({ licenseKey: 'qa-license', categoryId: 'cat-deleted' }))
      .rejects.toMatchObject({ code: 'PRODUCT_CATEGORY_CLOUD_DELETED' });
    expect(mocks.upsertCategory).not.toHaveBeenCalled();
  });

  it('rejects a local category carrying a different tenant identity', async () => {
    mocks.getCategoryById.mockResolvedValueOnce({
      id: 'cat-other', name: 'Otra tienda', isActive: true, licenseKey: 'other-license'
    });

    await expect(recoverCategory({ licenseKey: 'qa-license', categoryId: 'cat-other' }))
      .rejects.toMatchObject({ code: 'PRODUCT_CATEGORY_TENANT_MISMATCH' });
    expect(mocks.upsertCategory).not.toHaveBeenCalled();
  });

  it('rejects local deletion evidence before any Cloud write', async () => {
    mocks.getCategoryById.mockResolvedValueOnce({ id: 'cat-local-deleted', name: 'Higiene QA', isActive: true });
    mocks.getDeletedCategoryById.mockResolvedValueOnce({ id: 'cat-local-deleted', deletionPending: true });

    await expect(recoverCategory({ licenseKey: 'qa-license', categoryId: 'cat-local-deleted' }))
      .rejects.toMatchObject({ code: 'PRODUCT_CATEGORY_LOCAL_DELETED' });
    expect(mocks.pullCatalogSnapshot).not.toHaveBeenCalled();
    expect(mocks.upsertCategory).not.toHaveBeenCalled();
  });

  it('rejects an unresolved category delete in the outbox before recovery', async () => {
    mocks.getCategoryById.mockResolvedValueOnce({ id: 'cat-delete-pending', name: 'Higiene QA', isActive: true });
    mocks.listOperationsForEntity.mockResolvedValueOnce([{
      id: 'delete-op', entityType: 'category', operation: 'delete',
      entityId: 'cat-delete-pending', status: 'pending'
    }]);

    await expect(recoverCategory({ licenseKey: 'qa-license', categoryId: 'cat-delete-pending' }))
      .rejects.toMatchObject({ code: 'PRODUCT_CATEGORY_DELETE_PENDING' });
    expect(mocks.pullCatalogSnapshot).not.toHaveBeenCalled();
    expect(mocks.upsertCategory).not.toHaveBeenCalled();
  });

  it('rejects another Cloud category with the same normalized name', async () => {
    mocks.getCategoryById.mockResolvedValueOnce({ id: 'cat-local', name: ' Generales QA ', isActive: true });
    mocks.pullCatalogSnapshot.mockResolvedValueOnce({
      ...snapshotPage(),
      categories: [{ id: 'cat-cloud', name: 'generales   qa', is_active: true }],
      has_more: false
    });

    await expect(recoverCategory({ licenseKey: 'qa-license', categoryId: 'cat-local' }))
      .rejects.toMatchObject({ code: 'PRODUCT_CATEGORY_CLOUD_DUPLICATE' });
    expect(mocks.upsertCategory).not.toHaveBeenCalled();
  });

  it('uses the same recovery key across two tabs so Cloud stores one original category', async () => {
    const localCategory = { id: 'cat-concurrent', name: 'Generales QA', isActive: true };
    const cloudCategories = [];
    mocks.getCategoryById.mockResolvedValue(localCategory);
    mocks.pullCatalogSnapshot.mockImplementation(async () => ({
      ...snapshotPage(), categories: [...cloudCategories], has_more: false
    }));
    mocks.upsertCategory.mockImplementation(async ({ category, idempotencyKey }) => {
      let confirmed = cloudCategories.find((item) => item.id === category.id);
      if (!confirmed) {
        confirmed = { ...category, is_active: true, server_version: 1 };
        cloudCategories.push(confirmed);
      }
      return { success: true, category: confirmed, idempotency_key: idempotencyKey };
    });

    const results = await Promise.all([
      recoverCategory({ licenseKey: 'qa-license', categoryId: 'cat-concurrent' }),
      recoverCategory({ licenseKey: 'qa-license', categoryId: 'cat-concurrent' })
    ]);

    expect(results).toHaveLength(2);
    expect(cloudCategories).toHaveLength(1);
    expect(mocks.upsertCategory).toHaveBeenCalled();
    expect(mocks.upsertCategory.mock.calls.every(([args]) => (
      args.idempotencyKey === 'product:category:recovery:cat-concurrent'
    ))).toBe(true);
  });

  it('keeps a stale second tab from projecting the category confirmed by the current tab', async () => {
    const localCategory = { id: 'cat-cross-tab', name: 'Generales QA', isActive: true };
    const cloudCategories = [];
    let releaseCurrentTab;
    let releaseStaleTab;
    let resolveCurrentReady;
    let resolveStaleReady;
    let resolveCloudRead;
    let signalCloudRead;
    let currentChecks = 0;
    let staleChecks = 0;
    let staleTabCurrent = true;
    const currentBarrier = new Promise((resolve) => { releaseCurrentTab = resolve; });
    const staleBarrier = new Promise((resolve) => { releaseStaleTab = resolve; });
    const currentReady = new Promise((resolve) => { resolveCurrentReady = resolve; });
    const staleReady = new Promise((resolve) => { resolveStaleReady = resolve; });
    const cloudReadStarted = new Promise((resolve) => { signalCloudRead = resolve; });
    mocks.getCategoryById.mockResolvedValue(localCategory);
    mocks.pullCatalogSnapshot.mockImplementationOnce(() => new Promise((resolve) => {
      resolveCloudRead = resolve;
      signalCloudRead();
    }));
    mocks.upsertCategory.mockImplementation(async ({ category, idempotencyKey }) => {
      let confirmed = cloudCategories.find((item) => item.id === category.id);
      if (!confirmed) {
        confirmed = { ...category, is_active: true, server_version: 1 };
        cloudCategories.push(confirmed);
      }
      return { success: true, category: confirmed, idempotency_key: idempotencyKey };
    });
    const currentTabGuard = vi.fn(async () => {
      currentChecks += 1;
      if (currentChecks === 2) {
        resolveCurrentReady();
        await currentBarrier;
      }
    });
    const staleTabGuard = vi.fn(async () => {
      staleChecks += 1;
      if (staleChecks === 2) {
        resolveStaleReady();
        await staleBarrier;
      }
      if (!staleTabCurrent) {
        throw Object.assign(new Error('stale tab context'), {
          code: 'PRODUCT_CATEGORY_RECOVERY_CONTEXT_CHANGED'
        });
      }
    });

    const currentTab = recoverCategory({
      licenseKey: 'qa-license', categoryId: localCategory.id, assertContextCurrent: currentTabGuard
    });
    const staleTab = recoverCategory({
      licenseKey: 'qa-license', categoryId: localCategory.id, assertContextCurrent: staleTabGuard
    });
    await Promise.all([currentReady, staleReady]);
    releaseCurrentTab();
    await cloudReadStarted;
    resolveCloudRead({ ...snapshotPage(), categories: [], has_more: false });
    await expect(currentTab).resolves.toMatchObject({ id: localCategory.id });

    staleTabCurrent = false;
    releaseStaleTab();
    await expect(staleTab).rejects.toMatchObject({ code: 'PRODUCT_CATEGORY_RECOVERY_CONTEXT_CHANGED' });

    expect(mocks.upsertCategory).toHaveBeenCalledOnce();
    expect(cloudCategories).toHaveLength(1);
    expect(mocks.applyCloudCategory).toHaveBeenCalledOnce();
  });

  it('checks Cloud after a timeout before retrying the same recovery identity', async () => {
    const localCategory = { id: 'cat-timeout', name: 'Higiene QA', isActive: true };
    let cloudCategory = null;
    mocks.getCategoryById.mockResolvedValueOnce(localCategory);
    mocks.pullCatalogSnapshot.mockImplementation(async () => ({
      ...snapshotPage(), categories: cloudCategory ? [cloudCategory] : [], has_more: false
    }));
    mocks.upsertCategory.mockImplementationOnce(async ({ category }) => {
      cloudCategory = { ...category, is_active: true, server_version: 1 };
      const error = new Error('network timeout after commit');
      error.code = '57014';
      throw error;
    });

    await expect(recoverCategory({ licenseKey: 'qa-license', categoryId: 'cat-timeout' }))
      .resolves.toMatchObject({ id: 'cat-timeout', name: 'Higiene QA' });

    expect(mocks.upsertCategory).toHaveBeenCalledOnce();
    expect(mocks.pullCatalogSnapshot).toHaveBeenCalledTimes(2);
    expect(mocks.applyCloudCategory).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'cat-timeout' }),
      expect.objectContaining({
        beforeWrite: expect.any(Function), protectLocalChanges: true,
        recoveryCategory: localCategory
      })
    );
  });

  it('reconciles the same identity after a second timeout while the original context is still authorized', async () => {
    const localCategory = { id: 'cat-second-timeout', name: 'Higiene QA', isActive: true };
    let cloudCategory = null;
    mocks.getCategoryById.mockResolvedValueOnce(localCategory);
    mocks.pullCatalogSnapshot.mockImplementation(async () => ({
      ...snapshotPage(), categories: cloudCategory ? [cloudCategory] : [], has_more: false
    }));
    mocks.upsertCategory.mockImplementation(async ({ category, idempotencyKey }) => {
      if (mocks.upsertCategory.mock.calls.length === 1) {
        const error = new Error('network timeout before commit');
        error.code = '57014';
        throw error;
      }
      cloudCategory = { ...category, is_active: true, server_version: 1 };
      const error = new Error('network timeout after commit');
      error.code = '57014';
      error.idempotencyKey = idempotencyKey;
      throw error;
    });

    await expect(recoverCategory({ licenseKey: 'qa-license', categoryId: localCategory.id }))
      .resolves.toMatchObject({ id: localCategory.id, name: localCategory.name });

    expect(mocks.pullCatalogSnapshot).toHaveBeenCalledTimes(3);
    expect(mocks.upsertCategory).toHaveBeenCalledTimes(2);
    expect(mocks.upsertCategory.mock.calls.map(([args]) => args.idempotencyKey)).toEqual([
      'product:category:recovery:cat-second-timeout',
      'product:category:recovery:cat-second-timeout'
    ]);
    expect(mocks.applyCloudCategory).toHaveBeenCalledWith(
      expect.objectContaining({ id: localCategory.id }),
      expect.objectContaining({
        beforeWrite: expect.any(Function), protectLocalChanges: true,
        recoveryCategory: localCategory
      })
    );
  });

  it('stops before the second timeout query when the actor changes during the retry', async () => {
    let actorCurrent = true;
    const assertContextCurrent = vi.fn(() => {
      if (!actorCurrent) {
        throw Object.assign(new Error('actor context changed'), {
          code: 'PRODUCT_CATEGORY_RECOVERY_CONTEXT_CHANGED'
        });
      }
    });
    const localCategory = { id: 'cat-second-timeout-revoked', name: 'Higiene QA', isActive: true };
    let upsertCount = 0;
    mocks.getCategoryById.mockResolvedValueOnce(localCategory);
    mocks.pullCatalogSnapshot.mockResolvedValue({ ...snapshotPage(), categories: [], has_more: false });
    mocks.upsertCategory.mockImplementation(async () => {
      upsertCount += 1;
      if (upsertCount === 2) actorCurrent = false;
      const error = new Error('network timeout');
      error.code = '57014';
      throw error;
    });

    await expect(recoverCategory({
      licenseKey: 'qa-license', categoryId: localCategory.id, assertContextCurrent
    })).rejects.toMatchObject({ code: 'PRODUCT_CATEGORY_RECOVERY_CONTEXT_CHANGED' });

    expect(mocks.upsertCategory).toHaveBeenCalledTimes(2);
    expect(mocks.pullCatalogSnapshot).toHaveBeenCalledTimes(2);
    expect(mocks.applyCloudCategory).not.toHaveBeenCalled();
  });

  it('does not apply a successful-looking response with a different category ID or recovery receipt', async () => {
    mocks.getCategoryById.mockResolvedValueOnce({ id: 'cat-original', name: 'Generales QA', isActive: true });
    mocks.pullCatalogSnapshot.mockResolvedValueOnce({ ...snapshotPage(), categories: [], has_more: false });
    mocks.upsertCategory.mockResolvedValueOnce({
      success: true,
      category: { id: null, name: 'Generales QA', is_active: true },
      idempotency_key: 'another-operation'
    });

    await expect(recoverCategory({ licenseKey: 'qa-license', categoryId: 'cat-original' }))
      .rejects.toMatchObject({ code: 'PRODUCT_CATEGORY_RECOVERY_NOT_CONFIRMED' });
    expect(mocks.applyCloudCategory).not.toHaveBeenCalled();
  });
});
