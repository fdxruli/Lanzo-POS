import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../db/dexie';
import { loadData, softDeleteWithCascadeSafe, updateProductSafe } from '../../database';

vi.mock('../../db/dexie', () => ({
  db: {
    isOpen: () => true,
    table: vi.fn()
  },
  STORES: {
    CATEGORIES: 'categories',
    MENU: 'menu',
    PRODUCT_BATCHES: 'productBatches',
    DELETED_CATEGORIES: 'deletedCategories',
    DELETED_MENU: 'deletedMenu'
  }
}));

vi.mock('../../database', () => ({
  createProductWithInitialInventorySafe: vi.fn(),
  loadData: vi.fn(),
  loadDataPaginated: vi.fn(),
  saveBatchAndSyncProductSafe: vi.fn(),
  saveImageToDB: vi.fn(),
  softDeleteWithCascadeSafe: vi.fn(),
  updateProductSafe: vi.fn()
}));

vi.mock('../../db/general', () => ({
  categoriesRepository: {
    getActiveCategories: vi.fn()
  }
}));

vi.mock('../../utils', () => ({
  generateID: vi.fn((prefix = 'id') => `${prefix}-generated`)
}));

describe('productLocalRepository.prepareProduct', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('crea lote inicial SHELF_LIFE con expiryDate y alertTargetDate calculadas', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 24, 12));
    const { productLocalRepository } = await import('../productLocalRepository');

    const prepared = await productLocalRepository.prepareProduct({
      id: '1782274601471',
      name: 'Volt',
      rubroContext: 'abarrotes',
      price: 20,
      cost: 10,
      stock: 2,
      trackStock: true,
      expirationMode: 'SHELF_LIFE',
      shelfLifeValue: 7,
      shelfLifeUnit: 'months',
      batchManagement: { enabled: true }
    });

    expect(prepared.batches).toHaveLength(1);
    expect(prepared.batches[0]).toMatchObject({
      id: 'batch-1782274601471-initial',
      productId: '1782274601471',
      stock: 2,
      expiryDate: '2027-01-24T00:00:00.000Z',
      alertTargetDate: '2027-01-24T00:00:00.000Z',
      alertType: 'VIDA_UTIL_ESTIMADA'
    });
  });

  it('no arrastra fechas residuales cuando expirationMode es NONE', async () => {
    const { productLocalRepository } = await import('../productLocalRepository');

    const prepared = await productLocalRepository.prepareProduct({
      id: 'none-product',
      name: 'Sin caducidad',
      rubroContext: 'abarrotes',
      price: 20,
      cost: 10,
      stock: 2,
      trackStock: true,
      expirationMode: 'NONE',
      expiryDate: '2026-07-01T00:00:00.000Z',
      alertTargetDate: '2026-07-01T00:00:00.000Z',
      batchManagement: { enabled: true }
    });

    expect(prepared.batches[0]).toMatchObject({
      expiryDate: null,
      alertTargetDate: null,
      alertType: null
    });
  });

  it('preserves the default supplier in the initial batch traceability', async () => {
    const { productLocalRepository } = await import('../productLocalRepository');
    const prepared = await productLocalRepository.prepareProduct({
      id: 'supplier-product', name: 'Arroz', rubroContext: 'abarrotes', price: 20, cost: 10, stock: 4,
      trackStock: true, expirationMode: 'NONE', supplier: 'Distribuidora Centro'
    });

    expect(prepared.batches[0].supplier).toBe('Distribuidora Centro');
  });

  it('requires an explicit rubric for a new product and blocks persisted rubric changes', async () => {
    const { productLocalRepository } = await import('../productLocalRepository');
    await expect(productLocalRepository.prepareProduct({ id: 'missing-rubro', name: 'Nuevo' }))
      .rejects.toMatchObject({ code: 'PRODUCT_RUBRO_REQUIRED' });
    const existing = {
      id: 'persisted-shirt', name: 'Camisa', createdAt: '2026-01-01T00:00:00.000Z',
      rubroContext: 'apparel', metadata: { supplier: 'Proveedor histórico' },
      quickVariants: [{ id: 'old-partial', talla: 'M' }]
    };
    await expect(productLocalRepository.prepareProduct({
      ...existing, rubroContext: 'hardware', name: 'Camisa actualizada'
    }, existing)).rejects.toMatchObject({ code: 'PRODUCT_RUBRO_CHANGE_REQUIRES_REVIEW' });
  });

  it('preserves a legacy rubric and historical fields when an ordinary edit omits rubric context', async () => {
    const { productLocalRepository } = await import('../productLocalRepository');
    const existing = {
      id: 'legacy-product', name: 'Producto antiguo', createdAt: '2025-01-01T00:00:00.000Z',
      metadata: { legacy_domain_field: { retained: true } },
      recipe: [{ ingredientId: 'legacy-ingredient', quantity: 2 }],
      batchManagement: { enabled: true }, rubroContext: 'General'
    };
    const prepared = await productLocalRepository.prepareProduct({
      id: existing.id, name: 'Nombre corregido'
    }, existing);

    expect(prepared.product).toMatchObject({
      rubroContext: 'otro', metadata: { legacy_domain_field: { retained: true } },
      recipe: [{ ingredientId: 'legacy-ingredient', quantity: 2 }],
      batchManagement: { enabled: true }
    });
  });

  it('lists all local batches for the selected product', async () => {
    const { productLocalRepository } = await import('../productLocalRepository');
    const batches = [{ id: 'lot-a', productId: 'medicine-vi' }];
    const toArray = vi.fn().mockResolvedValue(batches);
    const equals = vi.fn().mockReturnValue({ toArray });
    const where = vi.fn().mockReturnValue({ equals });
    db.table.mockReturnValue({ where });

    await expect(productLocalRepository.getBatchesByProductId('medicine-vi')).resolves.toEqual(batches);
    expect(db.table).toHaveBeenCalledWith('productBatches');
    expect(where).toHaveBeenCalledWith('productId');
    expect(equals).toHaveBeenCalledWith('medicine-vi');
  });

  it('keeps existing apparel variants out of initial batches while editing', async () => {
    const { productLocalRepository } = await import('../productLocalRepository');
    const existing = { id: 'shirt-1', name: 'Playera', createdAt: '2026-01-01T00:00:00.000Z', stock: 4 };
    const prepared = await productLocalRepository.prepareProduct({
      ...existing,
      price: 30,
      cost: 12,
      trackStock: true,
      stock: 4,
      quickVariants: [{ id: 'batch-shirt-blue-m', talla: 'M', color: 'Azul', stock: 4, cost: 12, price: 30 }]
    }, existing);

    expect(prepared.editing).toBe(true);
    expect(prepared.batches).toEqual([]);
  });

  it('changes product shelf-life defaults without recreating or overwriting existing batches', async () => {
    const { productLocalRepository } = await import('../productLocalRepository');
    const existing = {
      id: 'produce-1', name: 'Manzanas', stock: 5, price: 20, cost: 10,
      createdAt: '2026-08-01T00:00:00.000Z', expirationMode: 'STRICT',
      expiryDate: '2026-08-11T00:00:00.000Z'
    };

    const prepared = await productLocalRepository.prepareProduct({
      ...existing,
      expirationMode: 'SHELF_LIFE',
      expiryDate: null,
      shelfLifeValue: 7,
      shelfLifeUnit: 'days'
    }, existing);

    expect(prepared.product).toMatchObject({
      expirationMode: 'SHELF_LIFE',
      shelfLifeValue: 7,
      shelfLifeUnit: 'days',
      expiryDate: null
    });
    expect(prepared.batches).toEqual([]);
  });
});

describe('recipe ingredient dependency protection', () => {
  afterEach(() => {
    vi.mocked(db.table).mockReset();
    vi.mocked(loadData).mockReset();
    vi.mocked(softDeleteWithCascadeSafe).mockReset();
    vi.mocked(updateProductSafe).mockReset();
  });

  it('blocks deleting, deactivating and changing the unit of an ingredient in an active dish', async () => {
    const { productLocalRepository } = await import('../productLocalRepository');
    const ingredient = { id: 'flour', name: 'Harina', productType: 'ingredient',
      isActive: true, trackStock: true, unit: 'kg' };
    const dish = { id: 'pizza', name: 'Pizza', productType: 'sellable', isActive: true,
      recipe: [{ ingredientId: 'flour', quantity: 0.2, unit: 'kg' }] };
    vi.mocked(loadData).mockResolvedValue(ingredient);
    vi.mocked(db.table).mockImplementation(() => ({
      filter: vi.fn(() => ({ first: vi.fn(async () => dish) }))
    }));
    await expect(productLocalRepository.deleteProductLocal('flour')).rejects.toThrow('Pizza');
    await expect(productLocalRepository.toggleProductStatusLocal(ingredient, false)).rejects.toThrow('Pizza');
    await expect(productLocalRepository.prepareProduct({ ...ingredient, unit: 'g' }, ingredient)).rejects.toThrow('Pizza');
    expect(softDeleteWithCascadeSafe).not.toHaveBeenCalled();
    expect(updateProductSafe).not.toHaveBeenCalled();
  });

  it('allows deleting an unreferenced ingredient', async () => {
    const { productLocalRepository } = await import('../productLocalRepository');
    const ingredient = { id: 'salt', name: 'Sal', productType: 'ingredient', isActive: true };
    vi.mocked(loadData).mockResolvedValue(ingredient);
    vi.mocked(db.table).mockImplementation(() => ({
      filter: vi.fn(() => ({ first: vi.fn(async () => undefined) })),
      update: vi.fn(async () => 1)
    }));
    vi.mocked(softDeleteWithCascadeSafe).mockResolvedValue({ success: true });
    await expect(productLocalRepository.deleteProductLocal('salt')).resolves.toMatchObject({ success: true });
    expect(softDeleteWithCascadeSafe).toHaveBeenCalledOnce();
  });

  it('blocks direct local activation of a medicine with pending classification', async () => {
    const { productLocalRepository } = await import('../productLocalRepository');
    const pendingMedicine = {
      id: 'medicine-pending', isActive: false,
      metadata: { pharmacy: { kind: 'medicine', fraction: null, status: 'pending' } }
    };
    vi.mocked(loadData).mockResolvedValue(pendingMedicine);

    await expect(productLocalRepository.toggleProductStatusLocal(pendingMedicine, true)).rejects.toMatchObject({
      code: 'PHARMACY_CLASSIFICATION_REQUIRED',
      message: expect.stringMatching(/clasificación sanitaria válida/i)
    });
    expect(updateProductSafe).not.toHaveBeenCalled();
  });
});
