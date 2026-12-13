// @vitest-environment node
import 'fake-indexeddb/auto';
import { execFileSync } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const snapshotPage = (rows = {}) => ({
  success: true, snapshot_contract: 'keyset_reference_v1', snapshot_contract_version: 1,
  snapshot_reference_change_seq: 8, safe_change_seq: 8, sync_deferred: false,
  categories: [], products: [], batches: [], limit: 500,
  has_more: false, snapshot_complete: true, next_page_cursor: null, ...rows
});

const mocks = vi.hoisted(() => ({
  recover: vi.fn(), contract: vi.fn(), snapshot: vi.fn(), category: vi.fn(), negotiateSnapshotProtocol: vi.fn(),
  addInventoryEntry: vi.fn(),
  getMeta: vi.fn(), setMeta: vi.fn(), advanceMeta: vi.fn(),
  tenantLease: vi.fn(), readInventory: vi.fn(), saveConflict: vi.fn(),
  listLaboratoryRemapConflicts: vi.fn(), listConfirmedReconciliationOperations: vi.fn(),
  assertOperationActorCurrent: vi.fn(), dataAuthority: 'cloud'
}));

vi.mock('../../db/dexie', async () => {
  const { default: Dexie } = await import('dexie');
  const db = new Dexie('catalog-recovery-cutover');
  db.version(1).stores({
    menu: '&id', categories: '&id', productBatches: '&id,productId', deletedMenu: '&id',
    active_ingredients: 'id, &[businessKey+nameKey], nameKey, businessKey, isActive, syncStatus, updatedAt',
    deletedCategories: '&id', sales: '&id,status', layaways: '&id,status', inventoryEvents: '&id,productId',
    posSyncOutbox: '&id,entityType'
  });
  return { db, STORES: {
    MENU: 'menu', CATEGORIES: 'categories', PRODUCT_BATCHES: 'productBatches', DELETED_MENU: 'deletedMenu',
    ACTIVE_INGREDIENTS: 'active_ingredients',
    DELETED_CATEGORIES: 'deletedCategories', SALES: 'sales', LAYAWAYS: 'layaways', INVENTORY_EVENTS: 'inventoryEvents'
  } };
});
vi.mock('../../sync/syncConstants', async (loadActual) => {
  const actual = await loadActual();
  return { ...actual, POS_SYNC_STORES: { ...actual.POS_SYNC_STORES, OUTBOX: 'posSyncOutbox' } };
});
vi.mock('../../database', async () => {
  const { db } = await import('../../db/dexie');
  return {
    loadData: async (storeName, key = null) => {
      const table = db.table(storeName);
      return key ? table.get(key) : table.toArray();
    }
  };
});
vi.mock('../../db/general', () => ({ categoriesRepository: {} }));
vi.mock('../../utils', () => ({ generateID: vi.fn() }));
vi.mock('../../../store/useAppStore', () => ({
  useAppStore: { getState: () => ({ licenseDetails: { license_key: 'CUTOVER' } }) }
}));
vi.mock('../../tenant/localTenantGuard', () => ({
  assertLocalTenantAccess: vi.fn(),
  isLocalTenantAccessError: (error) => error.code === 'TENANT_RUNTIME_STALE',
  runWithLocalTenantSyncLease: mocks.tenantLease
}));
vi.mock('../../inventory/inventoryEntryService', () => ({
  listLocalOnlyInventoryEntriesForRecovery: vi.fn(async () => [])
}));
vi.mock('../../sync/syncOutboxService', () => ({ syncOutboxService: {
  listInventoryEntriesForRecovery: mocks.readInventory,
  listLaboratoryRemapConflicts: mocks.listLaboratoryRemapConflicts,
  listConfirmedLocalReconciliationOperations: mocks.listConfirmedReconciliationOperations,
  listOperationsForEntity: vi.fn(async () => [])
} }));
vi.mock('../../sync/syncMetaService', () => ({ syncMetaService: {
  getMeta: mocks.getMeta, setMeta: mocks.setMeta, advanceMeta: mocks.advanceMeta
} }));
vi.mock('../../sync/syncConflictService', () => ({ syncConflictService: { saveConflict: mocks.saveConflict } }));
vi.mock('../../auth/actorRuntimeController', () => ({
  actorRuntimeController: {
    capture: () => ({ assertCurrent() {} }),
    getState: () => ({ actorKey: 'admin:cutover', actorType: 'admin', sessionId: 'session-cutover',
      permissions: ['products', 'inventory'], tenant: { opaqueId: 'CUTOVER' }, deviceRef: 'device-cutover' })
  }
}));
vi.mock('../../auth/productInventoryAuthority', () => ({
  PRODUCT_INVENTORY_DATA_AUTHORITY: { LOCAL: 'local', CLOUD: 'cloud', UNAVAILABLE: 'unavailable' },
  captureProductInventoryMutation: vi.fn(() => ({
    actorType: 'admin', actorId: 'admin-cutover', actorKey: 'admin:cutover', generation: 1,
    dataAuthorityMode: mocks.dataAuthority, dataAuthorityLicenseKey: 'CUTOVER',
    assertCurrent() {}
  })),
  assertProductInventoryMutationCurrent: vi.fn((handle) => {
    handle.assertCurrent();
    if (handle.dataAuthorityMode !== mocks.dataAuthority) throw Object.assign(new Error('authority changed'), { code: 'ACTOR_CONTEXT_STALE' });
  }),
  assertProductInventoryOperationActorCurrent: mocks.assertOperationActorCurrent,
  getProductInventoryMutationRequirements: vi.fn(({ payload = {} }) => (
    (payload.initialBatches?.length || Number(payload.product?.stock) > 0) ? ['products', 'inventory'] : ['products']
  )),
  hasInitialProductStock: (product = {}) => Number(product.stock || 0) > 0 || Number(product.committedStock || 0) > 0
}));
vi.mock('../productCloudRepository', () => ({ productCloudRepository: {
  recoverLocalProductGroup: mocks.recover, getLocalCatalogRecoveryContract: mocks.contract,
  negotiateSnapshotProtocol: mocks.negotiateSnapshotProtocol, pullCatalogSnapshot: mocks.snapshot,
  upsertCategory: mocks.category, addInventoryEntry: mocks.addInventoryEntry
} }));
vi.mock('../productEvents', () => ({ notifyProductsChanged: vi.fn() }));

import { db } from '../../db/dexie';
import { productLocalCatalogRecovery } from '../productLocalCatalogRecovery';
import { productConfirmedProjectionReconciliation } from '../productConfirmedProjectionReconciliation';
import { productLocalRepository } from '../productLocalRepository';
import { productMigrationService } from '../productMigrationService';
import { batchToCloudPayload, productToCloudPayload } from '../productMapper';

const licenseKey = 'CUTOVER';
const createdAt = '2026-08-01T00:00:00.000Z';
const local = (id) => ({
  id, name: id, sku: id, stock: 4, committedStock: 0, cost: 5, price: 10, createdAt,
  rubroContext: 'apparel', syncStatus: 'local', batchManagement: { enabled: true }
});
const lot = (id) => ({
  id: 'lot-' + id, productId: id, stock: 4, committedStock: 0, price: 10, cost: 5,
  createdAt, status: 'active', attributes: { size: 'M' }, syncStatus: 'local'
});
const asReceipt = ({ product, batches, idempotencyKey }) => ({
  success: true, outcome: 'created',
  product: {
    ...productToCloudPayload(product), license_id: licenseKey, laboratory_id: null,
    requires_prescription: false, server_version: 2, deleted_at: null
  },
  batches: batches.map((batch) => ({
    ...batchToCloudPayload(batch), license_id: licenseKey, server_version: 1, deleted_at: null
  })),
  idempotency_key: idempotencyKey
});

const seed = async (products) => {
  await db.table('menu').bulkPut(products);
  await db.table('productBatches').bulkPut(products.map(({ id }) => lot(id)));
};

describe('atomic catalog recovery and local confirmation', () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    await db.open();
    await Promise.all(db.tables.map((table) => table.clear()));
    mocks.tenantLease.mockImplementation(async (source, _options, operation) => {
      if (source.license_key !== licenseKey) {
        throw Object.assign(new Error('tenant changed'), { code: 'TENANT_RUNTIME_STALE' });
      }
      return operation();
    });
    mocks.readInventory.mockResolvedValue([]);
    mocks.dataAuthority = 'cloud';
    mocks.listLaboratoryRemapConflicts.mockResolvedValue([]);
    mocks.listConfirmedReconciliationOperations.mockResolvedValue([]);
    mocks.assertOperationActorCurrent.mockReturnValue(undefined);
    mocks.contract.mockResolvedValue({ success: true, contract_version: 1 });
    mocks.getMeta.mockResolvedValue(true);
    mocks.setMeta.mockResolvedValue(true);
    mocks.advanceMeta.mockImplementation(async (_key, seq) => seq);
    mocks.negotiateSnapshotProtocol.mockResolvedValue({ supported: true });
    mocks.snapshot.mockResolvedValue(snapshotPage());
    mocks.recover.mockImplementation(async (args) => asReceipt(args));
  });

  it('reconciles a confirmed category from a complete Cloud read without replaying its upsert', async () => {
    const category = {
      id: 'confirmed-category', name: 'Current Cloud category', is_active: true, server_version: 4
    };
    const receipt = {
      success: true, idempotency_key: 'confirmed-category-key',
      category: { id: category.id, name: 'Original receipt', is_active: true, server_version: 3 }
    };
    const operation = {
      id: 'confirmed-category-op', idempotencyKey: 'confirmed-category-key',
      licenseKey, entityType: 'category', entityId: category.id, operation: 'upsert',
      status: 'synced', remoteConfirmed: true, localReconciliationPending: true, result: receipt,
      payload: { expectedVersion: 2 }
    };
    await db.table('categories').put({
      id: category.id, name: 'Local pending category', serverVersion: 2,
      syncStatus: 'pending', pendingOperationId: operation.id, localMutationId: operation.idempotencyKey
    });
    await db.table('posSyncOutbox').put(operation);
    mocks.listConfirmedReconciliationOperations.mockResolvedValueOnce([operation]);
    mocks.snapshot.mockResolvedValueOnce(snapshotPage({ categories: [category] }));
    const actorHandle = {
      actorKey: 'admin:cutover', dataAuthorityMode: 'cloud',
      dataAuthorityLicenseKey: licenseKey, assertCurrent() {}
    };

    await expect(productConfirmedProjectionReconciliation.reconcileConfirmedOutboxProjections({
      licenseKey, actorHandle
    })).resolves.toMatchObject({ success: true, checked: 1, reconciled: 1, pending: 0 });

    expect(await db.table('categories').get(category.id)).toMatchObject({
      name: category.name, serverVersion: 4, syncStatus: 'synced', pendingOperationId: null
    });
    expect(await db.table('posSyncOutbox').get(operation.id)).toMatchObject({
      status: 'synced', remoteConfirmed: true, localReconciliationPending: false,
      localProjectionStatus: 'applied', result: receipt
    });
    expect(mocks.category).not.toHaveBeenCalled();
    expect(mocks.recover).not.toHaveBeenCalled();
  });

  it('keeps a newer category mutation intact when reconciling an older confirmed operation', async () => {
    const category = { id: 'category-newer-local', name: 'Current Cloud', is_active: true, server_version: 5 };
    const receipt = {
      success: true, idempotency_key: 'category-old-key',
      category: { id: category.id, name: 'Original Cloud', is_active: true, server_version: 4 }
    };
    const operation = {
      id: 'category-old-op', idempotencyKey: 'category-old-key', licenseKey,
      entityType: 'category', entityId: category.id, operation: 'upsert', status: 'synced',
      remoteConfirmed: true, localReconciliationPending: true, result: receipt
    };
    await db.table('categories').put({
      id: category.id, name: 'Later local edit', serverVersion: 4,
      syncStatus: 'pending', pendingOperationId: 'category-new-op', localMutationId: 'category-new-key'
    });
    await db.table('posSyncOutbox').put(operation);
    mocks.listConfirmedReconciliationOperations.mockResolvedValueOnce([operation]);
    mocks.snapshot.mockResolvedValueOnce(snapshotPage({ categories: [category] }));
    const actorHandle = {
      actorKey: 'admin:cutover', dataAuthorityMode: 'cloud',
      dataAuthorityLicenseKey: licenseKey, assertCurrent() {}
    };

    await expect(productConfirmedProjectionReconciliation.reconcileConfirmedOutboxProjections({
      licenseKey, actorHandle
    })).resolves.toMatchObject({ success: false, checked: 1, reconciled: 0, pending: 1 });

    expect(await db.table('categories').get(category.id)).toMatchObject({
      name: 'Later local edit', pendingOperationId: 'category-new-op', localMutationId: 'category-new-key'
    });
    expect(await db.table('posSyncOutbox').get(operation.id)).toMatchObject({
      localReconciliationPending: true, result: receipt
    });
  });

  it('completes an inventory receipt reconciliation after a deferred product/lot projection without replaying the movement', async () => {
    const productId = 'confirmed-inventory-product';
    const batchId = 'confirmed-inventory-batch';
    const idempotencyKey = 'confirmed-inventory-key';
    const product = {
      ...local(productId), stock: 9, serverVersion: 1, syncStatus: 'synced',
      lastSyncedAt: createdAt, isActive: true, trackStock: true,
      batchManagement: { enabled: true }
    };
    const batch = {
      ...lot(productId), id: batchId, stock: 9, serverVersion: 1, syncStatus: 'synced',
      lastSyncedAt: createdAt, isActive: true, expiryDate: '2027-12-31'
    };
    const receipt = {
      ...asReceipt({ product, batches: [batch], idempotencyKey }),
      receipt_outcome: 'confirmed', inventory_movement: { id: 'movement-applied-once' }
    };
    receipt.batch = receipt.batches[0];
    const operation = {
      id: 'inventory-entry-outbox', idempotencyKey, licenseKey,
      entityType: 'inventory_entry', entityId: productId, operation: 'create', status: 'synced',
      remoteConfirmed: true, localReconciliationPending: true,
      payload: { entry: { productId, batchId } }, result: receipt
    };
    await db.table('menu').put(product);
    await db.table('productBatches').put(batch);
    await db.table('inventoryEvents').put({
      id: `inventory-entry:${idempotencyKey}`, operationId: idempotencyKey,
      type: 'INVENTORY_ENTRY', productId, batchId, syncDisposition: 'cloud_authoritative',
      synced: false, cloudConfirmed: true, localReconciliationPending: true
    });
    await db.table('posSyncOutbox').put(operation);
    mocks.listConfirmedReconciliationOperations.mockResolvedValue([operation]);
    mocks.snapshot.mockResolvedValueOnce(snapshotPage({
      products: [receipt.product],
      batches: [{ id: batchId, product_id: productId, server_version: 1 }]
    }));
    const actorHandle = {
      actorKey: 'admin:cutover', dataAuthorityMode: 'cloud',
      dataAuthorityLicenseKey: licenseKey, assertCurrent() {}
    };

    await expect(productConfirmedProjectionReconciliation.reconcileConfirmedOutboxProjections({
      licenseKey, actorHandle
    })).resolves.toMatchObject({ success: false, checked: 1, reconciled: 0, pending: 1 });
    expect(await db.table('menu').get(productId)).toMatchObject({ stock: 9, serverVersion: 1 });
    expect(await db.table('productBatches').get(batchId)).toMatchObject({ stock: 9, serverVersion: 1 });
    expect(await db.table('inventoryEvents').get(`inventory-entry:${idempotencyKey}`)).toMatchObject({
      synced: false, localReconciliationPending: true
    });
    expect(await db.table('posSyncOutbox').get(operation.id)).toMatchObject({ localReconciliationPending: true });

    mocks.snapshot.mockResolvedValueOnce(snapshotPage({
      products: [receipt.product], batches: [receipt.batch]
    }));
    await expect(productConfirmedProjectionReconciliation.reconcileConfirmedOutboxProjections({
      licenseKey, actorHandle
    })).resolves.toMatchObject({ success: true, checked: 1, reconciled: 1, pending: 0 });

    expect(await db.table('menu').get(productId)).toMatchObject({ stock: 9, serverVersion: 2, syncStatus: 'synced' });
    expect(await db.table('productBatches').get(batchId)).toMatchObject({ stock: 9, serverVersion: 1, syncStatus: 'synced' });
    expect(await db.table('inventoryEvents').get(`inventory-entry:${idempotencyKey}`)).toMatchObject({
      synced: true, cloudConfirmed: true, localReconciliationPending: false,
      cloudResult: expect.objectContaining({ inventory_movement: { id: 'movement-applied-once' } })
    });
    expect(await db.table('posSyncOutbox').get(operation.id)).toMatchObject({
      status: 'synced', remoteConfirmed: true, localReconciliationPending: false,
      localProjectionStatus: 'applied', result: receipt
    });
    expect(mocks.snapshot).toHaveBeenCalledTimes(2);
    expect(mocks.category).not.toHaveBeenCalled();
    expect(mocks.recover).not.toHaveBeenCalled();
  });

  it('atomically reconciles a Cloud-created pharmacy lot from its receipt without rewriting the original request', async () => {
    const productId = 'cloud-created-lot-product';
    const batchId = 'canonical-cloud-created-lot';
    const idempotencyKey = 'cloud-created-lot-receipt';
    const manufacturerBatchId = 'MED-LOT-2026-QA';
    const expiryDate = '2099-10-31';
    const product = {
      ...local(productId), stock: 0, serverVersion: 1, syncStatus: 'synced', lastSyncedAt: createdAt,
      isActive: true, trackStock: true, expirationMode: 'STRICT', batchManagement: { enabled: true },
      metadata: { pharmacy: { version: 1, kind: 'medicine', fraction: 'V', status: 'confirmed', antibiotic: false } }
    };
    const batch = {
      ...lot(productId), id: batchId, stock: 5, serverVersion: 1, syncStatus: 'synced',
      isActive: true, expiryDate, manufacturerBatchId, attributes: null
    };
    const receipt = {
      ...asReceipt({ product: { ...product, stock: 5, serverVersion: 2 }, batches: [batch], idempotencyKey }),
      receipt_outcome: 'confirmed',
      inventory_movement: {
        id: 'cloud-movement-once', product_id: productId, batch_id: batchId,
        idempotency_key: idempotencyKey
      }
    };
    receipt.batch = receipt.batches[0];
    const entry = {
      operationId: idempotencyKey, productId, batchId: null, variantBatchId: null,
      quantity: 5, baseQuantity: 5, manufacturerBatchId, expiryDate,
      metadata: { pharmacyReceipt: {
        version: 1, manufacturerBatchId, expiryDate, documentType: 'factura', documentReference: 'QA-FAC-001'
      } }
    };
    const requestHash = JSON.stringify({ ...entry, occurredAt: null });
    const operation = {
      id: idempotencyKey, idempotencyKey, licenseKey, entityType: 'inventory_entry',
      entityId: productId, operation: 'create', status: 'synced', remoteConfirmed: true,
      localReconciliationPending: true, actorSensitivity: 'actor_bound',
      originActorKey: 'admin:cutover', originActorGeneration: 0,
      payload: { cloudPharmacyReceipt: true, entry }, result: receipt
    };
    await db.table('menu').put(product);
    await db.table('inventoryEvents').put({
      id: `inventory-entry:${idempotencyKey}`, operationId: idempotencyKey, type: 'INVENTORY_ENTRY',
      productId, batchId: null, delta: 5, previousStock: 0, newStock: 0,
      manufacturerBatchId, expiryDate, requestHash, syncDisposition: 'cloud_authoritative',
      synced: false, cloudConfirmed: true, localReconciliationPending: true, cloudResult: receipt
    });
    await db.table('posSyncOutbox').put(operation);
    mocks.listConfirmedReconciliationOperations.mockResolvedValue([operation]);
    mocks.assertOperationActorCurrent.mockImplementation((candidate) => {
      if (candidate.id === operation.id) {
        throw Object.assign(new Error('same actor restored in a new generation'), { code: 'ACTOR_CONTEXT_STALE' });
      }
      return undefined;
    });
    const actorHandle = {
      actorKey: 'admin:cutover', dataAuthorityMode: 'cloud',
      dataAuthorityLicenseKey: licenseKey, assertCurrent() {}
    };
    const acknowledgedInventoryEntry = {
      id: operation.id, licenseKey, entityId: productId, idempotencyKey, productId, batchId,
      requestedBatchId: null, result: receipt
    };

    await expect(productLocalRepository.applyCloudCatalog({ product: receipt.product }, {
      protectLocalChanges: true, requireInventoryProjection: true,
      requiredInventoryProductId: productId, requiredInventoryBatchId: batchId,
      requiredInventoryBatch: true, acknowledgedInventoryEntry
    })).rejects.toMatchObject({ code: 'PHARMACY_INVENTORY_REVIEW_REQUIRED' });
    expect(await db.table('menu').get(productId)).toMatchObject({ stock: 0, serverVersion: 1 });
    expect(await db.table('productBatches').get(batchId)).toBeUndefined();
    expect(await db.table('inventoryEvents').get(`inventory-entry:${idempotencyKey}`)).toMatchObject({
      batchId: null, synced: false, requestHash
    });

    mocks.snapshot.mockResolvedValueOnce(snapshotPage({ products: [receipt.product], batches: [] }));
    await expect(productConfirmedProjectionReconciliation.reconcileConfirmedOutboxProjections({
      licenseKey, actorHandle
    })).resolves.toMatchObject({ success: false, checked: 1, reconciled: 0, pending: 1 });
    expect(await db.table('menu').get(productId)).toMatchObject({ stock: 0, serverVersion: 1 });
    expect(await db.table('inventoryEvents').get(`inventory-entry:${idempotencyKey}`)).toMatchObject({
      batchId: null, synced: false, requestHash
    });
    expect(await db.table('posSyncOutbox').get(idempotencyKey)).toMatchObject({
      localReconciliationPending: true, payload: { entry: { batchId: null } }, result: receipt
    });

    mocks.snapshot.mockResolvedValueOnce(snapshotPage({
      products: [receipt.product], batches: [receipt.batch]
    }));
    await expect(productConfirmedProjectionReconciliation.reconcileConfirmedOutboxProjections({
      licenseKey, actorHandle
    })).resolves.toMatchObject({ success: true, checked: 1, reconciled: 1, pending: 0 });

    expect(await db.table('menu').get(productId)).toMatchObject({ stock: 5, serverVersion: 2, syncStatus: 'synced' });
    expect(await db.table('productBatches').get(batchId)).toMatchObject({
      productId, stock: 5, serverVersion: 1, syncStatus: 'synced', manufacturerBatchId, expiryDate
    });
    expect(await db.table('inventoryEvents').get(`inventory-entry:${idempotencyKey}`)).toMatchObject({
      batchId, manufacturerBatchId, expiryDate, synced: true, cloudConfirmed: true,
      localReconciliationPending: false, cloudResult: receipt, requestHash
    });
    expect(await db.table('inventoryEvents').count()).toBe(1);
    expect(await db.table('posSyncOutbox').get(idempotencyKey)).toMatchObject({
      status: 'synced', remoteConfirmed: true, localReconciliationPending: false,
      localProjectionStatus: 'applied', payload: { entry: { batchId: null } }, result: receipt
    });
    expect(mocks.assertOperationActorCurrent).not.toHaveBeenCalled();
    expect(mocks.addInventoryEntry).not.toHaveBeenCalled();
  });

  it.each(['foreign_tenant', 'unauthorized_actor'])(
    'does not apply a confirmed receipt for %s', async (identityFailure) => {
      const categoryId = `category-${identityFailure}`;
      const operation = {
        id: `${categoryId}-op`, idempotencyKey: `${categoryId}-key`,
        licenseKey: identityFailure === 'foreign_tenant' ? 'OTHER' : licenseKey,
        entityType: 'category', entityId: categoryId, operation: 'upsert', status: 'synced',
        remoteConfirmed: true, localReconciliationPending: true,
        ...(identityFailure === 'unauthorized_actor' ? { actorSensitivity: 'actor_bound' } : {}),
        result: { success: true, idempotency_key: `${categoryId}-key`, category: { id: categoryId, server_version: 2 } }
      };
      await db.table('categories').put({
        id: categoryId, name: 'Pending local category', syncStatus: 'pending',
        pendingOperationId: operation.id, localMutationId: operation.idempotencyKey
      });
      mocks.listConfirmedReconciliationOperations.mockResolvedValueOnce([operation]);
      if (identityFailure === 'unauthorized_actor') {
        mocks.assertOperationActorCurrent.mockImplementationOnce(() => {
          throw Object.assign(new Error('actor mismatch'), { code: 'ACTOR_PERMISSION_DENIED' });
        });
      }
      const actorHandle = {
        actorKey: 'admin:cutover', dataAuthorityMode: 'cloud',
        dataAuthorityLicenseKey: licenseKey, assertCurrent() {}
      };

      if (identityFailure === 'foreign_tenant') {
        await expect(productConfirmedProjectionReconciliation.reconcileConfirmedOutboxProjections({
          licenseKey, actorHandle
        })).resolves.toMatchObject({ success: false, reconciled: 0, pending: 1 });
      } else {
        await expect(productConfirmedProjectionReconciliation.reconcileConfirmedOutboxProjections({
          licenseKey, actorHandle
        })).resolves.toMatchObject({ success: false, checked: 1, reconciled: 0, pending: 1 });
      }
      expect(mocks.snapshot).not.toHaveBeenCalled();
      expect(await db.table('categories').get(categoryId)).toMatchObject({
        syncStatus: 'pending', pendingOperationId: operation.id
      });
    }
  );

  it('keeps a foreign actor receipt protected while reconciling an authorized operation', async () => {
    const foreignId = 'foreign-actor-category';
    const authorizedId = 'current-actor-category';
    const makeCategoryOperation = (categoryId, operationId, actorKey, generation) => ({
      id: operationId, idempotencyKey: `${operationId}-key`, licenseKey,
      entityType: 'category', entityId: categoryId, operation: 'upsert', status: 'synced',
      remoteConfirmed: true, localReconciliationPending: true,
      actorSensitivity: 'actor_bound', originActorKey: actorKey, originActorGeneration: generation,
      result: { success: true, idempotency_key: `${operationId}-key`,
        category: { id: categoryId, server_version: 2 } }
    });
    const foreignOperation = makeCategoryOperation(foreignId, 'foreign-op', 'staff:other', 8);
    const authorizedOperation = makeCategoryOperation(authorizedId, 'authorized-op', 'admin:cutover', 1);
    const foreignCategory = { id: foreignId, name: 'Foreign remote', is_active: true, server_version: 3 };
    const authorizedCategory = { id: authorizedId, name: 'Authorized remote', is_active: true, server_version: 3 };
    await db.table('categories').bulkPut([
      { id: foreignId, name: 'Foreign pending local', syncStatus: 'pending',
        pendingOperationId: foreignOperation.idempotencyKey, localMutationId: foreignOperation.idempotencyKey },
      { id: authorizedId, name: 'Authorized pending local', syncStatus: 'pending',
        pendingOperationId: authorizedOperation.idempotencyKey, localMutationId: authorizedOperation.idempotencyKey }
    ]);
    await db.table('posSyncOutbox').bulkPut([foreignOperation, authorizedOperation]);
    mocks.listConfirmedReconciliationOperations.mockResolvedValueOnce([foreignOperation, authorizedOperation]);
    mocks.assertOperationActorCurrent.mockImplementation((operation) => {
      if (operation.id === foreignOperation.id) {
        throw Object.assign(new Error('foreign actor'), { code: 'ACTOR_CONTEXT_STALE' });
      }
      return undefined;
    });
    mocks.snapshot.mockResolvedValueOnce(snapshotPage({ categories: [foreignCategory, authorizedCategory] }));
    const actorHandle = {
      actorKey: 'admin:cutover', dataAuthorityMode: 'cloud',
      dataAuthorityLicenseKey: licenseKey, assertCurrent() {}
    };

    await expect(productConfirmedProjectionReconciliation.reconcileConfirmedOutboxProjections({
      licenseKey, actorHandle
    })).resolves.toMatchObject({ success: false, checked: 2, reconciled: 1, pending: 1 });

    expect(await db.table('categories').get(foreignId)).toMatchObject({
      name: 'Foreign pending local', syncStatus: 'pending', pendingOperationId: foreignOperation.idempotencyKey
    });
    expect(await db.table('posSyncOutbox').get(foreignOperation.id)).toMatchObject({
      localReconciliationPending: true, result: foreignOperation.result
    });
    expect(await db.table('categories').get(authorizedId)).toMatchObject({
      name: authorizedCategory.name, syncStatus: 'synced', serverVersion: 3, pendingOperationId: null
    });
    expect(await db.table('posSyncOutbox').get(authorizedOperation.id)).toMatchObject({
      localReconciliationPending: false, localProjectionStatus: 'applied'
    });
    expect(mocks.assertOperationActorCurrent.mock.calls.map(([operation]) => operation.id))
      .toEqual([foreignOperation.id, authorizedOperation.id, authorizedOperation.id]);
  });

  it('stops the traversal when the general Cloud context changes after an operation denial', async () => {
    const categoryId = 'actor-context-changed-during-reconcile';
    const operation = {
      id: `${categoryId}-op`, idempotencyKey: `${categoryId}-key`, licenseKey,
      entityType: 'category', entityId: categoryId, operation: 'upsert', status: 'synced',
      remoteConfirmed: true, localReconciliationPending: true, actorSensitivity: 'actor_bound',
      originActorKey: 'staff:other', originActorGeneration: 9,
      result: { success: true, idempotency_key: `${categoryId}-key`, category: { id: categoryId, server_version: 2 } }
    };
    await db.table('categories').put({
      id: categoryId, name: 'Protected category', syncStatus: 'pending',
      pendingOperationId: operation.idempotencyKey, localMutationId: operation.idempotencyKey
    });
    await db.table('posSyncOutbox').put(operation);
    mocks.listConfirmedReconciliationOperations.mockResolvedValueOnce([operation]);
    mocks.assertOperationActorCurrent.mockImplementationOnce(() => {
      throw Object.assign(new Error('foreign actor'), { code: 'ACTOR_CONTEXT_STALE' });
    });
    const assertContextCurrent = vi.fn(() => {
      if (assertContextCurrent.mock.calls.length === 3) {
        throw Object.assign(new Error('tenant switched'), { code: 'PRODUCT_CATALOG_TENANT_CHANGED' });
      }
    });
    const actorHandle = {
      actorKey: 'admin:cutover', dataAuthorityMode: 'cloud',
      dataAuthorityLicenseKey: licenseKey, assertCurrent() {}
    };

    await expect(productConfirmedProjectionReconciliation.reconcileConfirmedOutboxProjections({
      licenseKey, actorHandle, assertContextCurrent
    })).rejects.toMatchObject({ code: 'PRODUCT_CATALOG_TENANT_CHANGED' });

    expect(assertContextCurrent).toHaveBeenCalledTimes(3);
    expect(mocks.snapshot).not.toHaveBeenCalled();
    expect(await db.table('categories').get(categoryId)).toMatchObject({
      name: 'Protected category', syncStatus: 'pending', pendingOperationId: operation.idempotencyKey
    });
  });

  it.each([false, true])('recovers all safe groups with 13 already confirmed, conflict = %s', async (conflict) => {
    await db.table('menu').bulkPut(Array.from({ length: 13 }, (_, index) => ({
      ...local('cloud-' + index), stock: 9, committedStock: 3, syncStatus: 'synced', serverVersion: 4,
      lastSyncedAt: createdAt
    })));
    await db.table('categories').put({ id: 'apparel', name: 'Apparel', color: '#cccccc', createdAt, syncStatus: 'local' });
    mocks.category.mockImplementation(async ({ category }) => ({ success: true, category: { ...category, server_version: 1 } }));
    await seed(Array.from({ length: 24 }, (_, index) => ({
      ...local('apparel-' + index), categoryId: 'apparel'
    })));
    if (conflict) mocks.recover.mockResolvedValueOnce({ success: false, code: 'DUPLICATE_SKU' });

    await expect(productMigrationService.runInitialMigrationIfNeeded({ licenseKey })).resolves.toMatchObject({
      success: !conflict, recovery: {
        recovered: conflict ? 24 : 25,
        issues: conflict ? [{ entityId: 'apparel-0', code: 'DUPLICATE_SKU' }] : []
      }
    });
    expect(await db.table('menu').count()).toBe(37);
    expect(await db.table('productBatches').count()).toBe(24);
    expect(await db.table('menu').get('cloud-0')).toMatchObject({
      stock: 9, committedStock: 3, syncStatus: 'synced', serverVersion: 4
    });
    expect(await db.table('menu').get('apparel-0')).toMatchObject({
      stock: 4, syncStatus: conflict ? 'conflict' : 'synced', conflictReason: conflict ? 'DUPLICATE_SKU' : null
    });
    expect(await db.table('menu').get('apparel-23')).toMatchObject({ stock: 4, syncStatus: 'synced' });
    expect(await db.table('categories').get('apparel')).toMatchObject({ syncStatus: 'synced' });
    expect(await db.table('productBatches').get('lot-apparel-23')).toMatchObject({
      stock: 4, committedStock: 0, syncStatus: 'synced'
    });
  });

  it('recovers unrelated Apparel while the original pharmacy receipt is still outstanding', async () => {
    await seed([{ ...local('medicine'), metadata: { pharmacy: { kind: 'medicine' } } }, local('apparel')]);
    mocks.readInventory.mockResolvedValue([{ entityId: 'medicine', status: 'failed' }]);

    await expect(productLocalCatalogRecovery.runUnsyncedCatalogRecovery({ licenseKey })).resolves.toMatchObject({
      recovered: 1, blocked: true, issues: [{ entityId: 'medicine', code: 'PRODUCT_RECOVERY_ORIGINAL_INVENTORY_OPERATION_PENDING' }]
    });
    expect(await db.table('menu').get('medicine')).toMatchObject({ stock: 4, syncStatus: 'local' });
    expect(await db.table('menu').get('apparel')).toMatchObject({ rubroContext: 'apparel', syncStatus: 'synced' });
  });

  it('retains pending data after an uncertain response and reuses the exact request', async () => {
    await seed([local('apparel')]);
    mocks.recover.mockRejectedValueOnce(new Error('Network timeout'));
    await expect(productLocalCatalogRecovery.runUnsyncedCatalogRecovery({ licenseKey })).resolves.toMatchObject({ blocked: true });
    expect(await db.table('menu').get('apparel')).toMatchObject({ stock: 4, syncStatus: 'local' });

    await expect(productLocalCatalogRecovery.runUnsyncedCatalogRecovery({ licenseKey })).resolves.toMatchObject({ success: true });
    expect(mocks.recover.mock.calls[0][0]).toMatchObject({
      idempotencyKey: mocks.recover.mock.calls[1][0].idempotencyKey,
      product: mocks.recover.mock.calls[1][0].product,
      batches: mocks.recover.mock.calls[1][0].batches
    });
    await expect(productLocalCatalogRecovery.runUnsyncedCatalogRecovery({ licenseKey }))
      .resolves.toMatchObject({ reason: 'no_unsynced_catalog' });
    expect(mocks.recover).toHaveBeenCalledTimes(2);
  });

  it('keeps pending changes and tombstones through pulls and delayed confirmations', async () => {
    await seed([local('edited')]);
    await db.table('deletedMenu').put({ id: 'deleted', deletionPending: true });
    const stale = asReceipt({
      product: { id: 'edited', stock: 1 }, batches: [], idempotencyKey: 'stale'
    });
    await expect(productLocalRepository.applyCloudCatalog({
      ...stale, products: [{ id: 'deleted', name: 'Deleted', stock: 2 }]
    }, { protectLocalChanges: true })).resolves.toMatchObject({ deferredCatalog: 2 });
    expect(await db.table('menu').get('deleted')).toBeUndefined();

    mocks.recover.mockImplementationOnce(async (args) => {
      await db.table('menu').update('edited', { price: 20 });
      return asReceipt(args);
    });
    await expect(productLocalCatalogRecovery.runUnsyncedCatalogRecovery({ licenseKey })).resolves.toMatchObject({
      blocked: true, issues: expect.arrayContaining([expect.objectContaining({ code: 'PRODUCT_RECOVERY_LOCAL_CHANGED' })])
    });
    expect(await db.table('menu').get('edited')).toMatchObject({ price: 20, stock: 4, syncStatus: 'local' });
  });

  it('preserves active local reservations even if their cached commitment is missing', async () => {
    await seed([local('held'), local('independent')]);
    await db.table('layaways').put({
      id: 'active-layaway', status: 'active', reservedInventory: [{ productId: 'held', quantity: 2 }]
    });
    await expect(productLocalCatalogRecovery.runUnsyncedCatalogRecovery({ licenseKey })).resolves.toMatchObject({
      recovered: 1, blocked: true, issues: [{ entityId: 'held', code: 'RECOVERY_LOCAL_RESERVATION_UNVERIFIED' }]
    });
    expect(mocks.recover).toHaveBeenCalledOnce();
    expect(await db.table('layaways').get('active-layaway')).toMatchObject({
      reservedInventory: [{ productId: 'held', quantity: 2 }]
    });
  });

  it('keeps the catalog pending without writes when the server migration is missing', async () => {
    await seed([local('apparel')]);
    await db.table('categories').put({ id: 'apparel', name: 'Apparel', createdAt, syncStatus: 'local' });
    mocks.contract.mockRejectedValueOnce({ code: 'PGRST202' });
    await expect(productMigrationService.runInitialMigrationIfNeeded({ licenseKey })).resolves.toMatchObject({
      success: false, blocked: true, recovery: { issues: [{ code: 'PGRST202' }] }
    });
    expect(mocks.category).not.toHaveBeenCalled();
    expect(mocks.recover).not.toHaveBeenCalled();
  });

  it('does not send cross-tenant or unauthorized local data', async () => {
    await seed([local('apparel')]);
    await expect(productLocalCatalogRecovery.runUnsyncedCatalogRecovery({ licenseKey: 'OTHER' }))
      .rejects.toMatchObject({ code: 'TENANT_RUNTIME_STALE' });
    await expect(productLocalCatalogRecovery.runUnsyncedCatalogRecovery({ licenseKey, canMigrateProducts: false }))
      .resolves.toMatchObject({ blocked: true, reason: 'permission_denied' });
    expect(mocks.recover).not.toHaveBeenCalled();
  });

  it.runIf(process.env.LANZO_CATALOG_TEST_POSTGRES === '1')('applies a real PostgreSQL receipt after losing the first response', async () => {
    const id = 'client-pg-' + process.pid;
    await seed([local(id)]);
    const execute = ({ product, batches, idempotencyKey }) => {
      const sql = `select public.pos_recover_local_product_group_v1('one','device-a','token-one',null,
        $p$${JSON.stringify(product)}$p$::jsonb, $b$${JSON.stringify(batches)}$b$::jsonb, '${idempotencyKey}');`;
      return JSON.parse(execFileSync('docker', [
        'exec', '-i', 'lanzo-catalog-recovery-pg', 'psql', '-X', '-qAt', '-U', 'postgres',
        '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'
      ], { input: sql, encoding: 'utf8' }));
    };
    mocks.recover.mockImplementationOnce(async (args) => {
      execute(args);
      throw new Error('response lost after commit');
    }).mockImplementation(async (args) => execute(args));

    await expect(productLocalCatalogRecovery.runUnsyncedCatalogRecovery({ licenseKey }))
      .resolves.toMatchObject({ blocked: true });
    await expect(productLocalCatalogRecovery.runUnsyncedCatalogRecovery({ licenseKey }))
      .resolves.toMatchObject({ success: true });
    expect(await db.table('menu').get(id)).toMatchObject({ syncStatus: 'synced', stock: 4, committedStock: 0, serverVersion: 2 });
    expect(await db.table('productBatches').get('lot-' + id)).toMatchObject({ syncStatus: 'synced', stock: 4, committedStock: 0 });
  });

  it('does not reinterpret unavailable Cloud authority as a local recovery write', async () => {
    await seed([local('authority-unknown')]);
    mocks.dataAuthority = 'unavailable';

    await expect(productLocalCatalogRecovery.runUnsyncedCatalogRecovery({ licenseKey }))
      .rejects.toMatchObject({ code: 'PRODUCT_CLOUD_AUTHORITY_UNAVAILABLE' });
    expect(mocks.contract).not.toHaveBeenCalled();
    expect(mocks.recover).not.toHaveBeenCalled();
    expect(await db.table('menu').get('authority-unknown')).toMatchObject({ syncStatus: 'local' });
  });
});
