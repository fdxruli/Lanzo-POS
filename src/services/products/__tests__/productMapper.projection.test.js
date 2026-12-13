import { describe, expect, it } from 'vitest';
import {
  batchToCloudPayload,
  cloudBatchToLocal,
  cloudProductToLocal,
  productToCloudPayload
} from '../productMapper';

const completeProduct = (overrides = {}) => ({
  ...productToCloudPayload({
    id: 'product-projection', name: 'Producto', description: 'Detalle',
    price: 20, cost: 8, stock: 5, expirationMode: 'STRICT',
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z'
  }),
  license_id: 'tenant-projection', laboratory_id: null, deleted_at: null, server_version: 5,
  requires_prescription: false,
  ...overrides
});

const completeBatch = (overrides = {}) => ({
  ...batchToCloudPayload({
    id: 'batch-projection', productId: 'product-projection', stock: 5,
    expiryDate: '2027-12-31T00:00:00.000Z', alertTargetDate: '2027-12-31T00:00:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z'
  }),
  license_id: 'tenant-projection', deleted_at: null, server_version: 3,
  ...overrides
});

describe('Cloud catalog projection field semantics', () => {
  it('does not advance a product version for a newer but incomplete projection', () => {
    const existing = cloudProductToLocal(completeProduct(), {
      id: 'product-projection', serverVersion: 4,
      lastSyncedAt: '2026-12-01T00:00:00.000Z', syncStatus: 'synced', price: 20, stock: 5
    });

    const partial = cloudProductToLocal({ id: 'product-projection', server_version: 6 }, existing);

    expect(partial).toMatchObject({
      price: 20, stock: 5, serverVersion: 5, lastSyncedAt: null,
      syncStatus: 'error', projectionStatus: 'partial', conflictReason: 'CLOUD_PARTIAL_PROJECTION'
    });
  });

  it('keeps omitted batch dates ineligible for verification without advancing the batch version', () => {
    const existing = cloudBatchToLocal(completeBatch(), {
      id: 'batch-projection', productId: 'product-projection', serverVersion: 2,
      syncStatus: 'synced', lastSyncedAt: '2026-12-01T00:00:00.000Z',
      expiryDate: '2027-12-31T00:00:00.000Z', alertTargetDate: '2027-12-31T00:00:00.000Z', stock: 5
    });

    const partial = cloudBatchToLocal({
      id: 'batch-projection', product_id: 'product-projection', server_version: 4
    }, existing);

    expect(partial).toMatchObject({
      stock: 5, expiryDate: null, alertTargetDate: null, serverVersion: 3,
      lastSyncedAt: null, syncStatus: 'error', projectionStatus: 'partial'
    });
  });

  it('applies explicitly nullable commercial fields and batch dates as clears', () => {
    const product = cloudProductToLocal(completeProduct({
      description: null, min_stock: null, max_stock: null, presentation: null,
      location: '', sku: '',
      // Existing optional commercial metadata can be cleared by the server.
      metadata: { phase: 'pos_v2', primary_supplier: null }
    }), { id: 'product-projection', description: 'old', minStock: 4, maxStock: 8, presentation: 'Caja' });
    const batch = cloudBatchToLocal(completeBatch({
      expiry_date: null, alert_target_date: null, alert_type: null, supplier: null, notes: ''
    }), { id: 'batch-projection', expiryDate: '2027-12-31', alertTargetDate: '2027-12-31' });

    expect(product).toMatchObject({
      description: '', minStock: null, maxStock: null, presentation: null,
      location: '', sku: '', syncStatus: 'synced', serverVersion: 5
    });
    expect(batch).toMatchObject({
      expiryDate: null, alertTargetDate: null, alertType: null,
      supplier: null, notes: '', syncStatus: 'synced', serverVersion: 3
    });
  });

  it('accepts valid zero and false values without treating them as missing', () => {
    const product = cloudProductToLocal(completeProduct({
      stock: 0, committed_stock: 0, price: 0, cost: 0, is_active: false, track_stock: false
    }));
    const batch = cloudBatchToLocal(completeBatch({
      stock: 0, committed_stock: 0, cost: 0, price: 0, is_active: false, track_stock: false
    }));

    expect(product).toMatchObject({ stock: 0, committedStock: 0, price: 0, cost: 0, isActive: false, trackStock: false });
    expect(batch).toMatchObject({ stock: 0, committedStock: 0, cost: 0, price: 0, isActive: false, trackStock: false });
    expect(product.syncStatus).toBe('synced');
    expect(batch.syncStatus).toBe('synced');
  });

  it('does not advance a new version when a required projection field is omitted', () => {
    const partial = completeProduct({ server_version: 6 });
    delete partial.requires_prescription;
    const mapped = cloudProductToLocal(partial, {
      id: 'product-projection', serverVersion: 5, price: 20, stock: 5,
      syncStatus: 'synced', lastSyncedAt: '2026-12-02T00:00:00.000Z'
    });

    expect(mapped).toMatchObject({
      serverVersion: 5, syncStatus: 'error', lastSyncedAt: null,
      projectionStatus: 'partial', conflictReason: 'CLOUD_PARTIAL_PROJECTION'
    });
  });

  it('preserves explicit SQL NULL for an unclassified historical product', () => {
    const mapped = cloudProductToLocal(completeProduct({ requires_prescription: null }));

    expect(mapped).toMatchObject({ syncStatus: 'synced', serverVersion: 5 });
    expect(mapped.requiresPrescription).toBeUndefined();
  });

  it('rejects explicit NULL when a confirmed pharmacy class requires a prescription flag', () => {
    expect(() => cloudProductToLocal(completeProduct({
      metadata: {
        phase: 'fase2_products_catalog',
        pharmacy: { kind: 'medicine', status: 'confirmed', fraction: 'IV', antibiotic: false }
      },
      prescription_type: null,
      requires_prescription: null
    }))).toThrow(/PRODUCT_CLOUD_PROJECTION_.*requires_prescription/);
  });

  it.each([
    ['product stock', () => cloudProductToLocal({ id: 'p', server_version: 6, stock: null })],
    ['product expiration mode', () => cloudProductToLocal({ id: 'p', server_version: 6, expiration_mode: null })],
    ['product active state', () => cloudProductToLocal({ id: 'p', server_version: 6, is_active: null })],
    ['batch stock', () => cloudBatchToLocal({ id: 'b', product_id: 'p', server_version: 6, stock: null })],
    ['batch parent identity', () => cloudBatchToLocal({ id: 'b', product_id: null, server_version: 6 })],
    ['batch invalid expiration', () => cloudBatchToLocal({ id: 'b', product_id: 'p', server_version: 6, expiry_date: 'not-a-date' })]
  ])('rejects invalid explicit null or invalid values for %s', (_label, map) => {
    expect(map).toThrow(/PRODUCT_CLOUD_PROJECTION_/);
  });

  it('does not certify projections with invalid shelf-life or product status fields', () => {
    expect(() => cloudProductToLocal(completeProduct({ expiration_mode: 'SHELF_LIFE', shelf_life_value: 0 })))
      .toThrow(/PRODUCT_CLOUD_PROJECTION_/);
    expect(() => cloudBatchToLocal(completeBatch({ status: 'deleted' })))
      .toThrow(/PRODUCT_CLOUD_PROJECTION_/);
  });
});
