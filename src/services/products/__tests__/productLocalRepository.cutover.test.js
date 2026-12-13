import { beforeEach, describe, expect, it, vi } from 'vitest';

const rows = vi.hoisted(() => ({
  categories: [],
  active_ingredients: [],
  laboratories: [],
  menu: [],
  productBatches: [],
  deletedCategories: [],
  deletedMenu: [],
  sales: [],
  sync_outbox: []
}));

const databaseMocks = vi.hoisted(() => ({
  createProductWithInitialInventorySafe: vi.fn(),
  loadData: vi.fn(),
  loadDataPaginated: vi.fn(),
  saveBatchAndSyncProductSafe: vi.fn(),
  saveImageToDB: vi.fn(),
  softDeleteWithCascadeSafe: vi.fn(),
  updateProductSafe: vi.fn()
}));

const tableFor = (storeName) => ({
  toArray: vi.fn(async () => rows[storeName].map((row) => ({ ...row }))),
  where: vi.fn((indexName) => ({
    anyOf: vi.fn((ids) => ({
      toArray: vi.fn(async () => rows[storeName].filter((row) => ids.includes(row[indexName])).map((row) => ({ ...row })))
    })),
    equals: vi.fn((value) => ({
      toArray: vi.fn(async () => rows[storeName].filter((row) => row[indexName] === value).map((row) => ({ ...row }))),
      first: vi.fn(async () => rows[storeName].find((row) => row[indexName] === value) || null)
    }))
  })),
  get: vi.fn(async (id) => rows[storeName].find((row) => row.id === id) || null),
  put: vi.fn(async (record) => {
    const index = rows[storeName].findIndex((row) => row.id === record.id);
    if (index >= 0) rows[storeName][index] = { ...record };
    else rows[storeName].push({ ...record });
    return record.id;
  }),
  update: vi.fn(async (id, changes) => {
    const index = rows[storeName].findIndex((row) => row.id === id);
    if (index >= 0) rows[storeName][index] = { ...rows[storeName][index], ...changes };
    return index >= 0 ? 1 : 0;
  }),
  filter: vi.fn((predicate) => ({
    first: vi.fn(async () => rows[storeName].find(predicate) || null)
  }))
});

const tables = vi.hoisted(() => new Map());

vi.mock('../../db/dexie', () => ({
  db: {
    isOpen: () => true,
    open: vi.fn(),
    transaction: vi.fn(async (_mode, _table, callback) => callback()),
    table: vi.fn((name) => {
      if (!tables.has(name)) tables.set(name, tableFor(name));
      return tables.get(name);
    })
  },
  STORES: {
    CATEGORIES: 'categories',
    ACTIVE_INGREDIENTS: 'active_ingredients',
    LABORATORIES: 'laboratories',
    MENU: 'menu',
    PRODUCT_BATCHES: 'productBatches',
    DELETED_CATEGORIES: 'deletedCategories',
    DELETED_MENU: 'deletedMenu',
    SALES: 'sales'
  }
}));

vi.mock('../../database', () => ({
  createProductWithInitialInventorySafe: databaseMocks.createProductWithInitialInventorySafe,
  loadData: databaseMocks.loadData,
  loadDataPaginated: databaseMocks.loadDataPaginated,
  saveBatchAndSyncProductSafe: databaseMocks.saveBatchAndSyncProductSafe,
  saveImageToDB: databaseMocks.saveImageToDB,
  softDeleteWithCascadeSafe: databaseMocks.softDeleteWithCascadeSafe,
  updateProductSafe: databaseMocks.updateProductSafe
}));
vi.mock('../../db/general', () => ({ categoriesRepository: { getActiveCategories: vi.fn() } }));
vi.mock('../../utils', () => ({ generateID: vi.fn((prefix = 'id') => `${prefix}-generated`) }));

import { productLocalRepository } from '../productLocalRepository';
import { applyExpirationDateCorrectionCloud } from '../productExpirationDateCorrectionCloudSync';

describe('product local catalog cutover intent', () => {
  beforeEach(() => {
    Object.keys(rows).forEach((key) => { rows[key].length = 0; });
    tables.clear();
    vi.clearAllMocks();
    databaseMocks.createProductWithInitialInventorySafe.mockResolvedValue({ success: true });
    databaseMocks.saveBatchAndSyncProductSafe.mockResolvedValue({ success: true });
    databaseMocks.updateProductSafe.mockResolvedValue({ success: true });
    databaseMocks.softDeleteWithCascadeSafe.mockResolvedValue({ success: true });
  });

  it('reads one bounded tenant-local product/category snapshot and excludes soft-deleted products', async () => {
    rows.menu.push(
      { id: 'p1', name: 'Producto activo', isActive: true, stock: 5, cost: 2 },
      { id: 'p2', name: 'Producto inactivo', isActive: false },
      { id: 'deleted-camel', name: 'Baja 1', deletedAt: '2026-01-01' },
      { id: 'deleted-snake', name: 'Baja 2', deleted_timestamp: '2026-01-01' }
    );
    rows.categories.push(
      { id: 'c1', name: 'Categoría 1' },
      { id: 'c2', name: 'Categoría 2' }
    );
    const queries = [];
    for (const [tableName, storeName] of [['menu', 'menu'], ['categories', 'categories']]) {
      const table = {
        filter: vi.fn((predicate) => ({
          limit: vi.fn((maximum) => ({
            toArray: vi.fn(async () => {
              queries.push({ tableName, maximum });
              return rows[storeName].filter(predicate).slice(0, maximum);
            })
          }))
        }))
      };
      tables.set(tableName, table);
    }

    const snapshot = await productLocalRepository.getAssortmentCatalogSnapshot({ maxProducts: 2, maxCategories: 1 });

    expect(snapshot).toMatchObject({
      source: 'local_tenant_catalog',
      complete: false,
      productsTruncated: false,
      categoriesTruncated: true,
      products: [{ id: 'p1', stock: 5, cost: 2 }, { id: 'p2' }],
      categories: [{ id: 'c1' }]
    });
    expect(snapshot.products.some((product) => product.id.startsWith('deleted'))).toBe(false);
    expect(queries).toEqual(expect.arrayContaining([
      { tableName: 'menu', maximum: 3 },
      { tableName: 'categories', maximum: 2 }
    ]));
  });

  it('counts every non-deleted category association through the categoryId index', async () => {
    rows.menu.push(
      { id: 'active', categoryId: 'c1', isActive: true },
      { id: 'inactive', categoryId: 'c1', isActive: false },
      { id: 'ingredient', categoryId: 'c1', productType: 'ingredient' },
      { id: 'deleted-camel', categoryId: 'c1', deletedAt: '2026-01-01' },
      { id: 'deleted-snake', categoryId: 'c1', deleted_timestamp: '2026-01-01' },
      { id: 'other-category', categoryId: 'c2' },
      { id: 'uncategorized', categoryId: '' }
    );

    const counts = await productLocalRepository.getCategoryProductCounts(['c1', 'c2', 'c3']);

    expect(counts).toEqual({ c1: 3, c2: 1, c3: 0 });
    expect(tables.get('menu').where).toHaveBeenCalledWith('categoryId');
  });

  it('rejects stale entity versions independently while allowing a newer lot version', async () => {
    rows.menu.push({
      id: 'independent-versions', stock: 7, serverVersion: 8, syncStatus: 'synced',
      lastSyncedAt: '2026-12-12T00:00:00.000Z'
    });
    rows.productBatches.push({
      id: 'versioned-lot', productId: 'independent-versions', stock: 3,
      expiryDate: '2027-12-31', serverVersion: 1, syncStatus: 'synced',
      lastSyncedAt: '2026-12-12T00:00:00.000Z'
    });

    const result = await productLocalRepository.applyCloudCatalog({
      products: [{ id: 'independent-versions', stock: 0, server_version: 7 }],
      batches: [{
        id: 'versioned-lot', product_id: 'independent-versions', stock: 4,
        expiry_date: '2028-01-10', server_version: 2
      }]
    }, { protectLocalChanges: true });

    expect(result).toMatchObject({ products: 0, batches: 1, staleRecords: 1 });
    expect(rows.menu[0]).toMatchObject({ stock: 7, serverVersion: 8 });
    expect(rows.productBatches[0]).toMatchObject({ stock: 4, serverVersion: 2, expiryDate: '2028-01-10' });
  });

  it('defers unversioned product data and preserves omitted lot inventory fields', async () => {
    rows.menu.push({ id: 'partial-product', stock: 9, price: 15, serverVersion: 5, syncStatus: 'synced' });
    rows.productBatches.push({
      id: 'partial-lot', productId: 'partial-product', stock: 6,
      expiryDate: '2027-12-31', serverVersion: 2, syncStatus: 'synced',
      lastSyncedAt: '2026-12-12T00:00:00.000Z'
    });

    const result = await productLocalRepository.applyCloudCatalog({
      products: [{ id: 'partial-product', stock: null }],
      batches: [{ id: 'partial-lot', product_id: 'partial-product', server_version: 3 }]
    }, { protectLocalChanges: true });

    expect(result).toMatchObject({ products: 0, batches: 1, deferredCatalog: 1 });
    expect(rows.menu[0]).toMatchObject({ stock: 9, price: 15, serverVersion: 5 });
    expect(rows.productBatches[0]).toMatchObject({ stock: 6, expiryDate: '2027-12-31', serverVersion: 3 });
  });

  it('keeps pending local edits through pulls and only clears the matching mutation ACK', async () => {
    rows.menu.push({
      id: 'pending-ack', name: 'Pending local', stock: 5, serverVersion: 4,
      syncStatus: 'pending', pendingOperationId: 'new-mutation', localMutationId: 'new-mutation'
    });

    const pull = await productLocalRepository.applyCloudCatalog({
      products: [{ id: 'pending-ack', name: 'Old pull', stock: 6, server_version: 5 }]
    }, { protectLocalChanges: true });
    const oldAck = await productLocalRepository.applyCloudCatalog({
      products: [{ id: 'pending-ack', name: 'Old ACK', stock: 6, server_version: 5 }]
    }, { protectLocalChanges: true, acknowledgedMutationId: 'old-mutation' });

    expect(pull.deferredCatalog).toBe(1);
    expect(oldAck.deferredCatalog).toBe(1);
    expect(rows.menu[0]).toMatchObject({
      name: 'Pending local', syncStatus: 'pending', pendingOperationId: 'new-mutation'
    });

    const currentAck = await productLocalRepository.applyCloudCatalog({
      products: [{ id: 'pending-ack', name: 'Confirmed Cloud', stock: 5, server_version: 5 }]
    }, { protectLocalChanges: true, acknowledgedMutationId: 'new-mutation' });

    expect(currentAck).toMatchObject({ products: 1, deferredCatalog: 0 });
    expect(rows.menu[0]).toMatchObject({
      name: 'Confirmed Cloud', syncStatus: 'synced', pendingOperationId: null, serverVersion: 5
    });
  });

  it('commits an exact category ACK with its Cloud projection in the same transaction', async () => {
    rows.categories.push({
      id: 'category-ack', name: 'Local pending', syncStatus: 'pending',
      pendingOperationId: 'mutation-current', localMutationId: 'mutation-current'
    });
    rows.sync_outbox.push({
      id: 'operation-current', licenseKey: 'tenant-current', entityType: 'category',
      entityId: 'category-ack', idempotencyKey: 'mutation-current', status: 'processing'
    });

    await productLocalRepository.applyCloudCatalog({
      category: { id: 'category-ack', name: 'Cloud confirmed', server_version: 2 }
    }, {
      protectLocalChanges: true,
      acknowledgedMutationId: 'mutation-current',
      acknowledgedOutbox: {
        id: 'operation-current', licenseKey: 'tenant-current', entityType: 'category',
        entityId: 'category-ack', idempotencyKey: 'mutation-current', result: { success: true }
      }
    });

    expect(rows.categories[0]).toMatchObject({ name: 'Cloud confirmed', syncStatus: 'synced' });
    expect(rows.sync_outbox[0]).toMatchObject({ status: 'synced', result: { success: true } });
  });

  it('does not apply a category ACK to a different outbox mutation', async () => {
    rows.categories.push({
      id: 'category-ack-mismatch', name: 'Local pending', syncStatus: 'pending',
      pendingOperationId: 'mutation-current', localMutationId: 'mutation-current'
    });
    rows.sync_outbox.push({
      id: 'operation-current', licenseKey: 'tenant-current', entityType: 'category',
      entityId: 'category-ack-mismatch', idempotencyKey: 'mutation-newer', status: 'processing'
    });

    await expect(productLocalRepository.applyCloudCatalog({
      category: { id: 'category-ack-mismatch', name: 'Stale Cloud', server_version: 2 }
    }, {
      protectLocalChanges: true,
      acknowledgedMutationId: 'mutation-current',
      acknowledgedOutbox: {
        id: 'operation-current', licenseKey: 'tenant-current', entityType: 'category',
        entityId: 'category-ack-mismatch', idempotencyKey: 'mutation-current', result: { success: true }
      }
    })).rejects.toMatchObject({ code: 'PRODUCT_CATALOG_ACK_IDENTITY_CHANGED' });

    expect(rows.categories[0]).toMatchObject({ name: 'Local pending', pendingOperationId: 'mutation-current' });
    expect(rows.sync_outbox[0]).toMatchObject({ status: 'processing', idempotencyKey: 'mutation-newer' });
  });

  it('does not let a late product response recreate a tombstoned record', async () => {
    rows.deletedMenu.push({ id: 'deleted-late', deletionPending: true, serverVersion: 6 });
    const result = await productLocalRepository.applyCloudCatalog({
      products: [{ id: 'deleted-late', name: 'Tardío', stock: 12, server_version: 7 }]
    }, { protectLocalChanges: true });

    expect(result).toMatchObject({ products: 0, deferredCatalog: 1 });
    expect(rows.menu).toHaveLength(0);
    expect(rows.deletedMenu[0]).toMatchObject({ id: 'deleted-late', deletionPending: true });
  });

  it('updates only expiry fields atomically and leaves stock, costs, prices and the parent untouched', async () => {
    const batch = {
      id: 'expiry-free-batch', productId: 'expiry-free-product', stock: 5, committedStock: 1,
      cost: 3, price: 8, updateGlobalPrice: true, isActive: true, status: 'active',
      expiryDate: '2026-12-15T00:00:00.000Z', alertTargetDate: '2026-12-15T00:00:00.000Z',
      serverVersion: 3, syncStatus: 'local'
    };
    const product = { id: batch.productId, stock: 5, cost: 3, price: 8, isActive: true };
    rows.productBatches.push({ ...batch });
    rows.menu.push({ ...product });

    const result = await productLocalRepository.saveExpirationDateCorrectionLocal({
      batchSnapshot: batch,
      datePatch: {
        expiryDate: '2026-12-21T00:00:00.000Z',
        alertTargetDate: '2026-12-21T00:00:00.000Z'
      },
      sync: { syncStatus: 'local', localMutationId: 'date-local-1' }
    });

    expect(result).toMatchObject({ success: true });
    expect(rows.productBatches[0]).toMatchObject({
      id: batch.id,
      productId: batch.productId,
      stock: 5,
      committedStock: 1,
      cost: 3,
      price: 8,
      updateGlobalPrice: true,
      expiryDate: '2026-12-21T00:00:00.000Z',
      alertTargetDate: '2026-12-21T00:00:00.000Z',
      localMutationId: 'date-local-1'
    });
    expect(rows.menu[0]).toEqual(product);
  });

  it.each([
    ['concurrent inventory change', (batch) => ({ ...batch, stock: batch.stock + 1 })],
    ['archive after opening', (batch) => ({ ...batch, status: 'archived', isActive: false })],
    ['soft delete after opening', (batch) => ({ ...batch, deletedAt: '2026-12-08T00:00:00.000Z' })]
  ])('rejects an expiry correction after %s without recreating the batch', async (_label, updateBatch) => {
    const batch = {
      id: `expiry-local-${_label.replace(/\s+/g, '-')}`,
      productId: 'expiry-local-product', stock: 4, committedStock: 1, cost: 2, price: 6,
      updateGlobalPrice: true, isActive: true, status: 'active',
      expiryDate: '2026-12-15T00:00:00.000Z', alertTargetDate: '2026-12-15T00:00:00.000Z',
      serverVersion: 4
    };
    rows.productBatches.push(updateBatch({ ...batch }));
    rows.menu.push({ id: batch.productId, price: 6, cost: 2, stock: 4, isActive: true });

    const result = await productLocalRepository.saveExpirationDateCorrectionLocal({
      batchSnapshot: batch,
      datePatch: { expiryDate: '2026-12-22T00:00:00.000Z' },
      sync: { syncStatus: 'local' }
    });

    expect(result).toMatchObject({ success: false, code: 'BATCH_CHANGED' });
    expect(rows.productBatches).toHaveLength(1);
    expect(rows.productBatches[0].expiryDate).toBe('2026-12-15T00:00:00.000Z');
    expect(rows.menu[0]).toMatchObject({ price: 6, cost: 2, stock: 4 });
  });

  it('reconciles confirmed Cloud dates without overwriting inventory or parent pricing', async () => {
    const batch = {
      id: 'expiry-cloud-batch', productId: 'expiry-cloud-product', stock: 5, committedStock: 1,
      cost: 3, price: 8, updateGlobalPrice: true, isActive: true, status: 'active',
      expiryDate: '2026-12-15T00:00:00.000Z', alertTargetDate: '2026-12-15T00:00:00.000Z',
      serverVersion: 3, syncStatus: 'synced', lastSyncedAt: '2026-12-01T00:00:00.000Z'
    };
    const product = { id: batch.productId, stock: 5, cost: 3, price: 8, isActive: true };
    rows.productBatches.push({ ...batch });
    rows.menu.push({ ...product });

    const result = await applyExpirationDateCorrectionCloud({
      batchSnapshot: batch,
      datePatch: { expiryDate: '2026-12-21T00:00:00.000Z', alertTargetDate: '2026-12-21T00:00:00.000Z' },
      responseBatch: {
        id: batch.id, product_id: batch.productId,
        expiry_date: '2026-12-21T00:00:00.000Z', alert_target_date: '2026-12-21T00:00:00.000Z',
        server_version: 4, updated_at: '2026-12-08T00:00:00.000Z'
      }
    });

    expect(result.applied).toBe(true);
    expect(rows.productBatches[0]).toMatchObject({
      id: batch.id, productId: batch.productId, stock: 5, committedStock: 1,
      cost: 3, price: 8, updateGlobalPrice: true,
      expiryDate: '2026-12-21T00:00:00.000Z', alertTargetDate: '2026-12-21T00:00:00.000Z',
      serverVersion: 4
    });
    expect(rows.menu[0]).toEqual(product);
  });

  it('rejects Cloud date reconciliation after a concurrent local inventory change', async () => {
    const batch = {
      id: 'expiry-cloud-race', productId: 'expiry-cloud-race-product', stock: 5, cost: 3, price: 8,
      expiryDate: '2026-12-15T00:00:00.000Z', alertTargetDate: '2026-12-15T00:00:00.000Z',
      serverVersion: 3, syncStatus: 'synced', lastSyncedAt: '2026-12-01T00:00:00.000Z'
    };
    rows.productBatches.push({ ...batch, stock: 6 });
    rows.menu.push({ id: batch.productId, price: 8, cost: 3, stock: 6, isActive: true });

    const result = await applyExpirationDateCorrectionCloud({
      batchSnapshot: batch,
      datePatch: { expiryDate: '2026-12-21T00:00:00.000Z' },
      responseBatch: {
        id: batch.id, product_id: batch.productId,
        expiry_date: '2026-12-21T00:00:00.000Z', server_version: 4
      }
    });

    expect(result).toMatchObject({ applied: false, code: 'BATCH_CHANGED_AFTER_SAVE' });
    expect(rows.productBatches[0]).toMatchObject({ stock: 6, expiryDate: '2026-12-15T00:00:00.000Z' });
    expect(rows.menu[0]).toMatchObject({ price: 8, cost: 3, stock: 6 });
  });

  it('revalidates the recovery context after the category read and before Dexie writes', async () => {
    rows.categories.push({ id: 'category-recovery', name: 'Local', isActive: true });
    const categoriesTable = tableFor('categories');
    tables.set('categories', categoriesTable);
    let contextCurrent = true;
    categoriesTable.get.mockImplementationOnce(async (id) => {
      contextCurrent = false;
      return rows.categories.find((row) => row.id === id) || null;
    });
    const beforeWrite = vi.fn(() => {
      if (!contextCurrent) throw new Error('PRODUCT_CATEGORY_RECOVERY_CONTEXT_CHANGED');
    });

    await expect(productLocalRepository.applyCloudCategory({
      id: 'category-recovery', name: 'Cloud', is_active: true
    }, { beforeWrite })).rejects.toThrow('PRODUCT_CATEGORY_RECOVERY_CONTEXT_CHANGED');

    expect(beforeWrite).toHaveBeenCalled();
    expect(categoriesTable.put).not.toHaveBeenCalled();
    expect(rows.categories[0].name).toBe('Local');
  });

  it('exposes active mutations and product/category/batch tombstones to cutover recovery', async () => {
    rows.menu.push({ id: 'updated-product', name: 'Updated', syncStatus: 'local', serverVersion: 4 });
    rows.menu.push({
      id: 'deactivated-product',
      name: 'Deactivated',
      isActive: false,
      syncStatus: 'local',
      serverVersion: 5,
      lastSyncedAt: null,
      deletedAt: null
    });
    rows.menu.push({
      id: 'synced-inactive-product',
      name: 'Synced inactive',
      isActive: false,
      syncStatus: 'synced',
      serverVersion: 6,
      lastSyncedAt: '2026-08-15T00:00:00Z'
    });
    rows.deletedMenu.push({ id: 'deleted-product', deletedTimestamp: '2026-08-15T00:00:00Z', serverVersion: 7, deletionPending: true });
    rows.deletedCategories.push({ id: 'deleted-category', deletedTimestamp: '2026-08-15T00:00:00Z', serverVersion: 2, deletionPending: true });
    rows.productBatches.push({ id: 'deleted-batch', productId: 'updated-product', isActive: false, deletedAt: '2026-08-15T00:00:00Z', deletionPending: true, syncStatus: 'local' });

    await expect(productLocalRepository.listUnsyncedLocalCatalogForCloud()).resolves.toEqual({
      categories: [],
      activeIngredients: [],
      laboratories: [],
      products: [
        expect.objectContaining({ id: 'updated-product' }),
        expect.objectContaining({ id: 'deactivated-product', isActive: false })
      ],
      batches: [],
      deletes: {
        categories: [expect.objectContaining({ id: 'deleted-category' })],
        products: [expect.objectContaining({ id: 'deleted-product' })],
        batches: [expect.objectContaining({ id: 'deleted-batch' })]
      }
    });
  });

  it('does not emit a deletion intent after a tombstone was explicitly reconciled', async () => {
    rows.deletedMenu.push({ id: 'already-reconciled', deletionPending: false, syncStatus: 'synced' });
    rows.productBatches.push({ id: 'already-reconciled-batch', isActive: false, deletedAt: '2026-08-15T00:00:00Z', deletionPending: false, syncStatus: 'synced' });

    await expect(productLocalRepository.listUnsyncedLocalCatalogForCloud()).resolves.toMatchObject({
      deletes: { categories: [], products: [], batches: [] }
    });
  });

  it('does not delete a large previously synced PRO catalog merely because cloud sync is disabled', async () => {
    rows.menu.push(...Array.from({ length: 120 }, (_, index) => ({
      id: `pro-product-${index}`,
      name: `PRO ${index}`,
      syncStatus: 'synced',
      serverVersion: index + 1,
      lastSyncedAt: '2026-08-15T00:00:00.000Z',
      isActive: true
    })));

    const intent = await productLocalRepository.listUnsyncedLocalCatalogForCloud();
    expect(intent).toMatchObject({
      categories: [],
      activeIngredients: [],
      products: [],
      batches: [],
      deletes: { categories: [], products: [], batches: [] }
    });
    expect(rows.menu).toHaveLength(120);
  });

  it('turns a FREE status toggle into a fresh local mutation while preserving OCC version', async () => {
    rows.menu.push({
      id: 'toggle-product',
      isActive: true,
      serverVersion: 9,
      syncStatus: 'synced',
      lastSyncedAt: '2026-08-14T00:00:00.000Z',
      pendingOperationId: 'old-operation',
      localMutationId: 'old-mutation'
    });

    await expect(productLocalRepository.toggleProductStatusLocal(rows.menu[0], false))
      .resolves.toMatchObject({ success: true });

    expect(databaseMocks.updateProductSafe).toHaveBeenCalledWith('toggle-product', expect.objectContaining({
      isActive: false,
      serverVersion: 9,
      syncStatus: 'local',
      lastSyncedAt: null,
      pendingOperationId: null,
      localMutationId: 'mutation-generated',
      conflictReason: null
    }));
  });

  it('resets local metadata on category, product, and batch FREE writes without losing serverVersion', async () => {
    const oldMetadata = {
      serverVersion: 4,
      syncStatus: 'synced',
      lastSyncedAt: '2026-08-14T00:00:00.000Z',
      pendingOperationId: 'stale-operation',
      localMutationId: 'stale-mutation'
    };
    await productLocalRepository.saveCategoryLocal({ id: 'category-1', name: 'Category', ...oldMetadata });
    rows.menu.push({ id: 'product-1', ...oldMetadata });
    await productLocalRepository.savePreparedProductLocal({
      productId: 'product-1',
      product: { id: 'product-1', ...oldMetadata },
      batches: [],
      editing: true,
      inventoryValue: 0
    });
    await productLocalRepository.saveBatchLocal({ id: 'batch-1', productId: 'product-1', ...oldMetadata });

    expect(rows.categories[0]).toMatchObject({
      serverVersion: 4,
      syncStatus: 'local',
      lastSyncedAt: null,
      pendingOperationId: null,
      localMutationId: 'mutation-generated'
    });
    expect(databaseMocks.updateProductSafe).toHaveBeenCalledWith('product-1', expect.objectContaining({
      serverVersion: 4,
      syncStatus: 'local',
      lastSyncedAt: null,
      pendingOperationId: null,
      localMutationId: 'mutation-generated'
    }));
    expect(databaseMocks.saveBatchAndSyncProductSafe).toHaveBeenCalledWith(expect.objectContaining({
      serverVersion: 4,
      syncStatus: 'local',
      lastSyncedAt: null,
      pendingOperationId: null,
      localMutationId: 'mutation-generated'
    }));
  });

  it('gives category, product, and batch deletes independent local intent metadata', async () => {
    databaseMocks.softDeleteWithCascadeSafe.mockImplementation(async (storeName, deletedStore, id) => {
      rows[deletedStore].push({ id, serverVersion: 8, pendingOperationId: 'old-upsert' });
      return { success: true };
    });

    await productLocalRepository.deleteCategoryLocal('category-delete');
    await productLocalRepository.deleteProductLocal({ id: 'product-delete' });
    await productLocalRepository.deleteBatchLocal({
      id: 'batch-delete',
      productId: 'product-delete',
      serverVersion: 8,
      pendingOperationId: 'old-upsert'
    }, { syncStatus: 'local' });

    expect(rows.deletedCategories[0]).toMatchObject({
      id: 'category-delete',
      serverVersion: 8,
      syncStatus: 'local',
      lastSyncedAt: null,
      pendingOperationId: null,
      localMutationId: 'mutation-generated',
      deletionPending: true
    });
    expect(rows.deletedMenu[0]).toMatchObject({
      id: 'product-delete',
      syncStatus: 'local',
      lastSyncedAt: null,
      pendingOperationId: null,
      localMutationId: 'mutation-generated',
      deletionPending: true
    });
    expect(databaseMocks.saveBatchAndSyncProductSafe).toHaveBeenLastCalledWith(expect.objectContaining({
      id: 'batch-delete',
      serverVersion: 8,
      syncStatus: 'local',
      lastSyncedAt: null,
      pendingOperationId: null,
      localMutationId: 'mutation-generated',
      deletionPending: true
    }));
  });
});
