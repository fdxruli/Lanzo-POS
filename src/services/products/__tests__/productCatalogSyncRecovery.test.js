import { beforeEach, describe, expect, it, vi } from 'vitest';
import { batchToCloudPayload, productToCloudPayload } from '../productMapper';

const rows = {
  categories: new Map(),
  menu: new Map(),
  productBatches: new Map(),
  sales: new Map(),
  posSyncOutbox: new Map(),
  inventoryEvents: new Map()
};
let transactionImpl;

const table = (name) => ({
  toArray: vi.fn(async () => [...rows[name].values()]),
  bulkPut: vi.fn(async (records) => records.forEach((record) => rows[name].set(record.id, record))),
  where: vi.fn((field) => ({ equals: (value) => {
    const matched = () => [...rows[name].values()].filter((record) => record[field] === value);
    return {
      toArray: async () => matched(),
      filter: (predicate) => ({ first: async () => matched().find(predicate) || null })
    };
  } })),
  get: vi.fn(async (id) => rows[name].get(id) || null),
  put: vi.fn(async (record) => {
    rows[name].set(record.id, record);
    return record.id;
  })
});

vi.mock('../../db/dexie', () => ({
  db: {
    isOpen: () => true,
    open: vi.fn(),
    table,
    transaction: (...args) => transactionImpl(...args)
  },
  STORES: {
    CATEGORIES: 'categories',
    MENU: 'menu',
    PRODUCT_BATCHES: 'productBatches',
    SALES: 'sales',
    INVENTORY_EVENTS: 'inventoryEvents',
    DELETED_CATEGORIES: 'deletedCategories',
    DELETED_MENU: 'deletedMenu'
  }
}));

vi.mock('../../sync/syncConstants', async (loadActual) => {
  const actual = await loadActual();
  return {
    ...actual,
    POS_SYNC_STORES: { ...actual.POS_SYNC_STORES, OUTBOX: 'posSyncOutbox' }
  };
});

vi.mock('../../database', () => ({
  createProductWithInitialInventorySafe: vi.fn(), loadData: vi.fn(), loadDataPaginated: vi.fn(),
  saveBatchAndSyncProductSafe: vi.fn(), saveImageToDB: vi.fn(), softDeleteWithCascadeSafe: vi.fn(), updateProductSafe: vi.fn()
}));
vi.mock('../../db/general', () => ({ categoriesRepository: { getActiveCategories: vi.fn() } }));
vi.mock('../../utils', () => ({ generateID: vi.fn(() => 'generated') }));

beforeEach(() => {
  Object.values(rows).forEach((store) => store.clear());
  transactionImpl = async (...args) => args.at(-1)();
});

const cloudProduct = (product, serverVersion = 2) => ({
  ...productToCloudPayload(product),
  license_id: 'PHARMACY-TEST',
  laboratory_id: product.laboratoryId ?? product.laboratory_id ?? null,
  requires_prescription: product.requiresPrescription ?? product.requires_prescription ?? null,
  server_version: serverVersion,
  deleted_at: null
});

const cloudBatch = (batch, serverVersion = 1) => ({
  ...batchToCloudPayload(batch),
  license_id: 'PHARMACY-TEST',
  server_version: serverVersion,
  deleted_at: null
});

describe('product catalog snapshot application', () => {
  it('commits valid records and identifies one invalid legacy record without hiding it', async () => {
    const { productLocalRepository } = await import('../productLocalRepository');
    const result = await productLocalRepository.applyCloudCatalog({
      products: [
        cloudProduct({ id: 'legacy-1', name: 'Producto valido', price: 10, stock: 1 }),
        { name: 'Producto sin id', price: 10 }
      ],
      batches: [cloudBatch({ id: 'batch-1', product_id: 'legacy-1', stock: 1, cost: 2, price: 10 })]
    });

    expect(result).toMatchObject({ products: 1, batches: 1 });
    expect(result.rejected).toEqual([expect.objectContaining({
      entityType: 'product', entityId: null, index: 1, code: 'PRODUCT_CATALOG_RECORD_ID_REQUIRED'
    })]);
    expect(rows.menu.get('legacy-1')).toMatchObject({ serverVersion: 2, syncStatus: 'synced' });
  });

  it('keeps a saved category through a partial catalog refresh and product reopen', async () => {
    rows.menu.set('categorized-product', {
      id: 'categorized-product', name: 'Producto categorizado', categoryId: 'category-selected', stock: 4
    });
    const { productLocalRepository } = await import('../productLocalRepository');
    const { getProductFormDefaults } = await import('../../../components/products/form-v2/config/productFormDefaults');

    await productLocalRepository.applyCloudCatalog({
      products: [cloudProduct({
        id: 'categorized-product', name: 'Producto categorizado', categoryId: 'category-selected', stock: 7, committedStock: 0
      })]
    });

    const reopenedProduct = rows.menu.get('categorized-product');
    expect(reopenedProduct.categoryId).toBe('category-selected');
    expect(getProductFormDefaults({ productToEdit: reopenedProduct }).categoryId).toBe('category-selected');
  });


  it('does not overwrite locally pending pharmacy inventory during a pull', async () => {
    rows.menu.set('medicine-1', {
      id: 'medicine-1', name: 'Amoxicilina', stock: 15,
      metadata: { pharmacy: { kind: 'medicine', fraction: 'IV', status: 'confirmed' } }
    });
    rows.posSyncOutbox.set('receipt-original', {
      id: 'receipt-original', idempotencyKey: 'receipt-original',
      licenseKey: 'PHARMACY-TEST', entityType: 'inventory_entry',
      entityId: 'medicine-1', status: 'pending'
    });

    const { productLocalRepository } = await import('../productLocalRepository');
    const result = await productLocalRepository.applyCloudCatalog({
      products: [cloudProduct({
        id: 'medicine-1', name: 'Amoxicilina', stock: 10,
        metadata: { pharmacy: { kind: 'medicine', fraction: 'IV', status: 'confirmed' } }
      })]
    });
    expect(result.deferredInventory).toBe(1);
    expect(rows.menu.get('medicine-1').stock).toBe(15);
    expect(rows.posSyncOutbox.get('receipt-original').status).toBe('pending');
  });

  it('does not overwrite local-only Free receipts lacking any outbox row', async () => {
    rows.menu.set('medicine-1', {
      id: 'medicine-1', name: 'Amoxicilina', stock: 18,
      metadata: { pharmacy: { kind: 'medicine', fraction: 'IV', status: 'confirmed' } }
    });
    rows.inventoryEvents.set('local-only-receipt', {
      id: 'local-only-receipt', type: 'INVENTORY_ENTRY', productId: 'medicine-1',
      syncDisposition: 'local_only', licenseKey: 'PHARMACY-TEST'
    });

    const { productLocalRepository } = await import('../productLocalRepository');
    const result = await productLocalRepository.applyCloudCatalog({
      products: [cloudProduct({
        id: 'medicine-1', name: 'Amoxicilina', stock: 10,
        metadata: { pharmacy: { kind: 'medicine', fraction: 'IV', status: 'confirmed' } }
      })]
    });
    expect(result.deferredInventory).toBe(1);
    expect(rows.menu.get('medicine-1').stock).toBe(18);
    expect(rows.inventoryEvents.size).toBe(1);
  });

  it('surfaces an IndexedDB transaction failure with an actionable phase', async () => {
    transactionImpl = async () => { throw new DOMException('Quota exceeded', 'QuotaExceededError'); };
    const { productLocalRepository } = await import('../productLocalRepository');

    await expect(productLocalRepository.applyCloudCatalog({
      products: [{ id: 'product-1', name: 'Producto', price: 10 }]
    })).rejects.toMatchObject({
      code: 'PRODUCT_CATALOG_INDEXEDDB_APPLY_FAILED',
      catalogSyncContext: { phase: 'indexeddb_transaction_commit' }
    });
  });
});
