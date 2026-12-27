import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, STORES } from '../../db/dexie';
import { POS_SYNC_STORES } from '../../sync/syncConstants';
import { openTestTenantRuntime, closeTestTenantRuntime } from '../../../test/tenantRuntimeTestHarness';
import { useAppStore } from '../../../store/useAppStore';
import { addInventoryEntry, assertNoPendingGeneralPharmacyStock, markInventoryEntrySynced } from '../inventoryEntryService';
import { notifyProductsChanged } from '../../products/productEvents';
vi.mock('../../products/productEvents', () => ({ notifyProductsChanged: vi.fn() }));
vi.mock('../../db/tenantRuntimeRouter', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getTenantRuntimeReadiness: () => {
      const runtime = actual.getActiveTenantRuntime();
      return runtime ? { ready: true, runtime } : { ready: false, runtime: null };
    }
  };
});
vi.mock('../../auth/actorRuntimeController', () => ({
  ACTOR_RUNTIME_STATUS: {
    LOCKED: 'locked', AUTHENTICATING: 'authenticating', HANDOFF_CHECK: 'handoff_check', GRANTED: 'granted'
  },
  ACTOR_RUNTIME_ERROR_CODES: { CONTEXT_STALE: 'ACTOR_CONTEXT_STALE' },
  ActorRuntimeError: class ActorRuntimeError extends Error {
    constructor(code, details = {}) {
      super(code);
      this.code = code;
      this.details = details;
    }
  },
  actorRuntimeController: {
    subscribe: vi.fn(),
    getState: vi.fn(() => ({
      status: 'granted', actorType: 'admin', actorId: 'admin-test',
      actorKey: 'admin:admin-test', generation: 1
    })),
    capture: vi.fn(() => ({
      actorType: 'admin',
      actorId: 'admin-test',
      actorKey: 'admin:admin-test',
      generation: 1,
      assertCurrent: vi.fn()
    }))
  }
}));

const product = (overrides = {}) => ({
  id: 'product-1', name: 'Producto', stock: 10, cost: 4, price: 12,
  trackStock: true, isActive: true, batchManagement: { enabled: false }, ...overrides
});

describe('inventoryEntryService', () => {
  beforeEach(async () => {
    await openTestTenantRuntime();
    useAppStore.setState({
      appStatus: 'ready',
      licenseDetails: {
        license_key: 'LANZO-PRO-INVENTORY-TEST', valid: true, plan_code: 'pro',
        features: { cloud_pos_sync: true, cloud_products_sync: true }
      }
    });
  });

  afterEach(() => {
    closeTestTenantRuntime();
  });

  it('applies a non-batch delta once and writes one event and outbox row', async () => {
    await db.table(STORES.MENU).put(product());
    const first = await addInventoryEntry({ operationId: 'entry-non-batch', productId: 'product-1', quantity: 5, baseQuantity: 5 });
    const retry = await addInventoryEntry({ operationId: 'entry-non-batch', productId: 'product-1', quantity: 5, baseQuantity: 5 });

    expect(first.newStock).toBe(15);
    expect(retry.duplicate).toBe(true);
    expect((await db.table(STORES.MENU).get('product-1')).stock).toBe(15);
    expect(await db.table(STORES.INVENTORY_EVENTS).count()).toBe(1);
    expect(await db.table(POS_SYNC_STORES.OUTBOX).count()).toBe(1);
  });

  it('keeps an authorized Cloud inventory receipt pending while offline', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    try {
      await db.table(STORES.MENU).put(product());
      const result = await addInventoryEntry({
        operationId: 'entry-cloud-offline', productId: 'product-1', quantity: 2, baseQuantity: 2
      });

      expect(result).toMatchObject({ success: true, pending: true, newStock: 12 });
      expect(await db.table(STORES.INVENTORY_EVENTS).get('inventory-entry:entry-cloud-offline'))
        .toMatchObject({ syncDisposition: 'actor_bound', synced: false });
      expect(await db.table(POS_SYNC_STORES.OUTBOX).count()).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects a reused operation id with a different payload', async () => {
    await db.table(STORES.MENU).put(product());
    await addInventoryEntry({ operationId: 'entry-mismatch', productId: 'product-1', quantity: 5, baseQuantity: 5 });
    await expect(addInventoryEntry({ operationId: 'entry-mismatch', productId: 'product-1', quantity: 7, baseQuantity: 7 }))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' });
  });

  it('requires a real Apparel dimension and rejects auxiliary attributes as a selection', async () => {
    await db.table(STORES.MENU).put(product({ rubroContext: 'apparel', batchManagement: { enabled: true } }));
    const batch = { productId: 'product-1', stock: 0, isActive: true };
    await db.table(STORES.PRODUCT_BATCHES).bulkPut([
      { ...batch, id: 'shirt', attributes: { talla: 'M', color: 'Azul' } },
      { ...batch, id: 'other', attributes: { pao: '12M' } }
    ]);
    const entry = { productId: 'product-1', quantity: 1, baseQuantity: 1 };
    await expect(addInventoryEntry({ ...entry, operationId: 'missing' }))
      .rejects.toMatchObject({ code: 'VARIANT_REQUIRED' });
    await expect(addInventoryEntry({ ...entry, operationId: 'invalid', batchId: 'other' }))
      .rejects.toMatchObject({ code: 'VARIANT_NOT_FOUND' });
    await expect(addInventoryEntry({ ...entry, operationId: 'valid', batchId: 'shirt' }))
      .resolves.toMatchObject({ success: true });
  });

  it('updates only the selected batch and recalculates the parent projection', async () => {
    await db.table(STORES.MENU).put(product({ stock: 15, batchManagement: { enabled: true } }));
    await db.table(STORES.PRODUCT_BATCHES).bulkPut([
      { id: 'batch-a', productId: 'product-1', stock: 10, cost: 4, isActive: true, status: 'active' },
      { id: 'batch-b', productId: 'product-1', stock: 5, cost: 6, isActive: true, status: 'active' }
    ]);

    await addInventoryEntry({ operationId: 'entry-batch', productId: 'product-1', batchId: 'batch-a', quantity: 4, baseQuantity: 4 });

    expect((await db.table(STORES.PRODUCT_BATCHES).get('batch-a')).stock).toBe(14);
    expect((await db.table(STORES.PRODUCT_BATCHES).get('batch-b')).stock).toBe(5);
    expect((await db.table(STORES.MENU).get('product-1')).stock).toBe(19);
  });

  it('rejects entries when stock tracking is disabled', async () => {
    await db.table(STORES.MENU).put(product({ trackStock: false }));

    await expect(addInventoryEntry({
      operationId: 'entry-tracking-disabled', productId: 'product-1', quantity: 1, baseQuantity: 1
    })).rejects.toMatchObject({ code: 'STOCK_TRACKING_DISABLED' });
  });

  it('allows a normalized empty recipe but blocks a product with recipe ingredients', async () => {
    await db.table(STORES.MENU).put(product({ recipe: [] }));
    const received = await addInventoryEntry({
      operationId: 'entry-empty-recipe', productId: 'product-1', quantity: 1, baseQuantity: 1
    });
    expect(received.newStock).toBe(11);

    await db.table(STORES.MENU).put(product({ id: 'recipe-dish', recipe: [{ ingredientId: 'rice', quantity: 1 }] }));
    await expect(addInventoryEntry({
      operationId: 'entry-recipe-dish', productId: 'recipe-dish', quantity: 1, baseQuantity: 1
    })).rejects.toMatchObject({ code: 'RECIPE_INVENTORY_ENTRY_NOT_ALLOWED' });
  });

  it.each([0, -1])('rejects an invalid positive-only quantity: %s', async (quantity) => {
    await db.table(STORES.MENU).put(product());
    await expect(addInventoryEntry({ productId: 'product-1', quantity, baseQuantity: quantity }))
      .rejects.toMatchObject({ code: 'INVALID_QUANTITY' });
  });
});


const medicine = (overrides = {}) => product({
  stock: 0, expirationMode: 'STRICT', recipe: [], batchManagement: { enabled: true },
  metadata: { pharmacy: { version: 1, kind: 'medicine', fraction: 'IV', status: 'confirmed', antibiotic: true } },
  ...overrides
});

const pharmacyEntry = ({ operationId, batchId = null, quantity, invoice, manufacturerBatchId = null, expiryDate = null }) => ({
  operationId, productId: 'product-1', batchId, quantity, baseQuantity: quantity,
  inputUnit: 'caja', baseUnit: 'caja', supplier: 'Distribuidora QA',
  manufacturerBatchId, expiryDate, occurredAt: '2026-11-11T14:00:00.000Z',
  metadata: {
    pharmacyReceipt: {
      version: 1, supplier: 'Distribuidora QA', documentType: 'factura',
      documentReference: invoice, receivedAt: '2026-11-11T14:00:00.000Z',
      ...(manufacturerBatchId ? { manufacturerBatchId } : {}),
      ...(expiryDate ? { expiryDate } : {})
    }
  }
});

describe('pharmacy stage 2 - local reception', () => {
  beforeEach(async () => {
    await openTestTenantRuntime();
    useAppStore.setState({
      appStatus: 'ready', currentDeviceRole: 'admin', currentAdminUser: null, currentStaffUser: null,
      licenseDetails: {
        license_key: 'LANZO-FREE-PHARMACY-TEST', valid: true, plan_code: 'free_trial', max_devices: 1,
        device_role: 'admin', features: { cloud_pos_sync: false, cloud_products_sync: false, staff_roles: false }
      }
    });
  });
  afterEach(() => { closeTestTenantRuntime(); });

  it('accepts the entire business expiry day even after UTC midnight', async () => {
    const { isCurrentReceiptDate } = await import('../../products/batchStatus');
    const now = new Date('2026-12-02T03:00:00Z');
    const lot = { expiryDate: '2026-12-01' };
    expect(isCurrentReceiptDate(lot, 'America/Mexico_City', now)).toBe(true);
    expect(isCurrentReceiptDate(lot, 'UTC', now)).toBe(false);
  });

  it('receives other STRICT on one identity with idempotency, business dates and FAR evidence', async () => {
    const products = db.table(STORES.MENU);
    const batches = db.table(STORES.PRODUCT_BATCHES);
    await products.put(medicine({ metadata: { pharmacy: { kind: 'other' } } }));
    const lot = { productId: 'product-1', id: 'a', manufacturerBatchId: 'A', expiryDate: '2099-01-01',
      stock: 0, isActive: false, status: 'inactive', trackStock: false,
      metadata: { farCostAuthorityV1: { state: 'unknown', unitCost: null, hasAcquisitionHistory: false } } };
    await batches.put(lot);
    const receive = (operationId, quantity, patch = {}) => addInventoryEntry({
      operationId, productId: lot.productId, quantity, baseQuantity: quantity, unitCost: 90, batchId: 'a',
      metadata: { farCostRequestV1: { state: 'positive' } }, ...patch
    });
    await expect(receive('expired', 1, { batchId: null, manufacturerBatchId: 'X', expiryDate: '2000-01-01' }))
      .rejects.toMatchObject({ code: 'PHARMACY_EXPIRED_BATCH' });
    await expect(receive('conflict', 1, { batchId: null, manufacturerBatchId: ' a ', expiryDate: '2098-01-01' }))
      .rejects.toMatchObject({ code: 'BATCH_EXPIRY_CONFLICT' });
    expect(await db.table(STORES.INVENTORY_EVENTS).count()).toBe(0);
    await Promise.all([receive('first', 3), receive('first', 3)]);
    expect(await batches.get('a')).toMatchObject({ stock: 3, trackStock: true, isActive: true });
    await receive('second', 2);
    expect((await batches.get('a')).stock).toBe(5);
    await receive('third', 2, { batchId: null, manufacturerBatchId: 'B', expiryDate: '2099-01-01', unitCost: 70 });
    expect(await products.get(lot.productId)).toMatchObject({ stock: 7, cost: 84.2857 });
    expect(await db.table(STORES.INVENTORY_EVENTS).count()).toBe(3);
  });

  it('matches Cloud multilot cost, confirmed zero and unknown acquisition evidence', async () => {
    const products = db.table(STORES.MENU);
    const batches = db.table(STORES.PRODUCT_BATCHES);
    await products.put(medicine({ cost: 80 }));
    await batches.put({
      id: 'd04-a', productId: 'product-1', manufacturerBatchId: 'A', expiryDate: '2099-01-01',
      stock: 0, isActive: false, status: 'inactive', trackStock: false, attributes: null,
      metadata: { farCostAuthorityV1: { state: 'unknown', unitCost: null, hasAcquisitionHistory: false } }
    });
    const receive = (key, lot, quantity, unitCost, state, batchId = null) => {
      const entry = pharmacyEntry({
        operationId: key, invoice: key, manufacturerBatchId: lot, expiryDate: '2099-01-01', quantity, batchId
      });
      entry.metadata.farCostRequestV1 = { state, reason: 'Documented donation' };
      return addInventoryEntry({ ...entry, unitCost });
    };
    for (let i = 0; i < 2; i++) await receive('d04-first', 'A', 3, 90, 'positive', 'd04-a');
    expect(await products.get('product-1')).toMatchObject({ stock: 3, cost: 90 });
    await batches.update('d04-a', { attributes: { pao: '12M' }, committedStock: 1 });
    await products.update('product-1', { cost: 80 });
    for (let i = 0; i < 2; i++) await receive('d04-second', 'B', 2, 70, 'positive');
    expect(await products.get('product-1')).toMatchObject({ stock: 5, cost: 82, committedStock: 1 });
    expect(await db.table(STORES.INVENTORY_EVENTS).count()).toBe(2);
    await receive('d04-zero', 'C', 5, 0, 'zero_confirmed');
    expect(await products.get('product-1')).toMatchObject({ stock: 10, cost: 41 });
    await receive('d04-unknown', 'A', 1, null, 'unknown', 'd04-a');
    expect(await products.get('product-1')).toMatchObject({ stock: 11, cost: 41 });
  });

  it('stores separate documentary evidence for two receipts of the same lot and no duplicate on retry', async () => {
    await db.table(STORES.MENU).put(medicine());
    const first = pharmacyEntry({
      operationId: 'pharma-first', quantity: 10, invoice: 'FAC-QA-001',
      manufacturerBatchId: 'AMX-QA-2026-A', expiryDate: '2027-10-31'
    });
    const received = await addInventoryEntry(first);
    const second = pharmacyEntry({
      operationId: 'pharma-second', batchId: received.batch.id, quantity: 5, invoice: 'FAC-QA-002',
      manufacturerBatchId: 'AMX-QA-2026-A', expiryDate: '2027-10-31'
    });
    await addInventoryEntry(second);
    const retry = await addInventoryEntry(second);
    expect(retry.duplicate).toBe(true);

    const currentBatch = await db.table(STORES.PRODUCT_BATCHES).get(received.batch.id);
    expect(currentBatch.stock).toBe(15);
    expect(currentBatch.manufacturerBatchId).toBe('AMX-QA-2026-A');
    expect((await db.table(STORES.MENU).get('product-1')).stock).toBe(15);
    const events = await db.table(STORES.INVENTORY_EVENTS).where('productId').equals('product-1').toArray();
    expect(events).toHaveLength(2);
    expect(events.map((item) => item.metadata.pharmacyReceipt.documentReference).sort())
      .toEqual(['FAC-QA-001', 'FAC-QA-002']);
    expect(events.every((item) => item.supplier === 'Distribuidora QA'
      && item.syncDisposition === 'local_only' && item.synced)).toBe(true);
    expect(await db.table(POS_SYNC_STORES.OUTBOX).count()).toBe(0);
  });

  it('receives into an unarchived medical identity that currently has zero stock', async () => {
    await db.table(STORES.MENU).put(medicine());
    await db.table(STORES.PRODUCT_BATCHES).put({
      id: 'empty-medical-lot', productId: 'product-1', stock: 0, isActive: false,
      status: 'inactive', trackStock: false, committedStock: 0, activeStockStatus: 0,
      attributes: { pao: '12M' }, manufacturerBatchId: 'AMX-QA-EMPTY', expiryDate: '2027-10-31'
    });
    const received = await addInventoryEntry({
      operationId: 'pharma-empty-identity-receipt', productId: 'product-1', batchId: 'empty-medical-lot',
      quantity: 4, baseQuantity: 4, supplier: 'Distribuidora QA',
      occurredAt: '2026-11-11T14:00:00.000Z',
      metadata: { pharmacyReceipt: {
        version: 1, supplier: 'Distribuidora QA', documentType: 'factura', documentReference: 'FAC-EMPTY-001',
        receivedAt: '2026-11-11T14:00:00.000Z', manufacturerBatchId: 'AMX-QA-EMPTY', expiryDate: '2027-10-31'
      } }
    });

    expect(received).toMatchObject({ success: true, previousStock: 0, newStock: 4 });
    expect(await db.table(STORES.PRODUCT_BATCHES).get('empty-medical-lot')).toMatchObject({
      stock: 4, isActive: true, status: 'active', trackStock: true, activeStockStatus: 1,
      manufacturerBatchId: 'AMX-QA-EMPTY'
    });
    expect((await db.table(STORES.MENU).get('product-1')).stock).toBe(4);
    expect(await db.table(STORES.INVENTORY_EVENTS).count()).toBe(1);
  });

  it('projects independent batches and preserves the earlier expiry date', async () => {
    await db.table(STORES.MENU).put(medicine());
    const first = await addInventoryEntry(pharmacyEntry({
      operationId: 'pharma-a', quantity: 10, invoice: 'FAC-QA-001',
      manufacturerBatchId: 'AMX-QA-2026-A', expiryDate: '2027-10-31'
    }));
    const second = await addInventoryEntry(pharmacyEntry({
      operationId: 'pharma-b', quantity: 8, invoice: 'FAC-QA-003',
      manufacturerBatchId: 'AMX-QA-2026-B', expiryDate: '2027-04-30'
    }));
    expect(first.batch.id).not.toBe(second.batch.id);
    expect((await db.table(STORES.MENU).get('product-1')).stock).toBe(18);
    expect((await db.table(STORES.PRODUCT_BATCHES).get(second.batch.id)).expiryDate).toBe('2027-04-30');
  });

  it('rejects missing evidence, expired lots and duplicate manufacturer identities', async () => {
    await db.table(STORES.MENU).put(medicine());
    const entry = pharmacyEntry({
      operationId: 'pharma-check', quantity: 10, invoice: 'FAC-QA-001',
      manufacturerBatchId: 'AMX-QA-2026-A', expiryDate: '2027-10-31'
    });
    await expect(addInventoryEntry({ ...entry, metadata: {} }))
      .rejects.toMatchObject({ code: 'PHARMACY_PROVENANCE_REQUIRED' });
    await expect(addInventoryEntry({ ...entry, expiryDate: '2020-01-01' }))
      .rejects.toMatchObject({ code: 'PHARMACY_EXPIRED_BATCH' });
    await addInventoryEntry(entry);
    await expect(addInventoryEntry({ ...entry, operationId: 'pharma-duplicate', metadata: {
      pharmacyReceipt: { ...entry.metadata.pharmacyReceipt, documentReference: 'FAC-QA-002' }
    } })).rejects.toMatchObject({ code: 'PHARMACY_EXISTING_BATCH_REQUIRED' });
    expect((await db.table(STORES.MENU).get('product-1')).stock).toBe(10);
  });

  it('rejects a documentary lot identity that differs from the selected batch', async () => {
    await db.table(STORES.MENU).put(medicine());
    const entry = pharmacyEntry({
      operationId: 'pharma-document-mismatch', quantity: 2, invoice: 'FAC-MISMATCH',
      manufacturerBatchId: 'AMX-QA-2026-A', expiryDate: '2027-10-31'
    });
    entry.metadata.pharmacyReceipt.manufacturerBatchId = 'ANOTHER-LOT';

    await expect(addInventoryEntry(entry)).rejects.toMatchObject({ code: 'PHARMACY_RECEIPT_BATCH_MISMATCH' });
    expect((await db.table(STORES.MENU).get('product-1')).stock).toBe(0);
    expect(await db.table(STORES.PRODUCT_BATCHES).count()).toBe(0);
    expect(await db.table(STORES.INVENTORY_EVENTS).count()).toBe(0);
  });

  it('does not create a second identity for an archived empty pharmacy lot', async () => {
    await db.table(STORES.MENU).put(medicine());
    await db.table(STORES.PRODUCT_BATCHES).put({
      id: 'archived-lot', productId: 'product-1', stock: 0, isActive: false,
      status: 'archived', manufacturerBatchId: 'AMX-QA-2026-A', expiryDate: '2027-10-31'
    });
    await expect(addInventoryEntry(pharmacyEntry({
      operationId: 'pharma-archived', quantity: 10, invoice: 'FAC-QA-001',
      manufacturerBatchId: 'amx-qa-2026-a', expiryDate: '2027-10-31'
    }))).rejects.toMatchObject({ code: 'PHARMACY_ARCHIVED_BATCH_EXISTS' });
    expect((await db.table(STORES.MENU).get('product-1')).stock).toBe(0);
    expect(await db.table(STORES.PRODUCT_BATCHES).count()).toBe(1);
    expect(await db.table(STORES.INVENTORY_EVENTS).count()).toBe(0);
  });

  it('blocks a medicine whose sanitary classification is pending', async () => {
    await db.table(STORES.MENU).put(medicine({ metadata: { pharmacy: {
      kind: 'medicine', fraction: null, status: 'pending'
    } } }));
    await expect(addInventoryEntry(pharmacyEntry({
      operationId: 'pharma-pending-classification', quantity: 1, invoice: 'FAC-PENDING',
      manufacturerBatchId: 'PENDING-LOT', expiryDate: '2027-10-31'
    }))).rejects.toMatchObject({ code: 'PHARMACY_CLASSIFICATION_REQUIRED' });
    expect((await db.table(STORES.MENU).get('product-1')).stock).toBe(0);
    expect(await db.table(STORES.PRODUCT_BATCHES).count()).toBe(0);
  });

  it.each(['I', 'II', 'III'])('blocks ordinary receipt for controlled fraction %s', async (fraction) => {
    await db.table(STORES.MENU).put(medicine({ metadata: { pharmacy: {
      kind: 'medicine', fraction, status: 'confirmed', antibiotic: false
    } } }));
    await expect(addInventoryEntry(pharmacyEntry({
      operationId: `pharma-controlled-${fraction}`, quantity: 1, invoice: `FAC-${fraction}`,
      manufacturerBatchId: `CONTROLLED-${fraction}`, expiryDate: '2027-10-31'
    }))).rejects.toMatchObject({ code: 'PHARMACY_SPECIAL_RECEIPT_NOT_AVAILABLE' });
    expect((await db.table(STORES.MENU).get('product-1')).stock).toBe(0);
    expect(await db.table(STORES.PRODUCT_BATCHES).count()).toBe(0);
  });

  it('rejects unsupported special fractions and medicine without batch management', async () => {
    const entry = pharmacyEntry({
      operationId: 'pharma-special', quantity: 1, invoice: 'FAC-QA-001',
      manufacturerBatchId: 'AMX-QA-2026-A', expiryDate: '2027-10-31'
    });
    await db.table(STORES.MENU).put(medicine({
      metadata: { pharmacy: { kind: 'medicine', fraction: 'II', status: 'confirmed', antibiotic: false } }
    }));
    await expect(addInventoryEntry(entry)).rejects.toMatchObject({
      code: 'PHARMACY_SPECIAL_RECEIPT_NOT_AVAILABLE'
    });
    await db.table(STORES.MENU).put(medicine({ batchManagement: { enabled: false } }));
    await expect(addInventoryEntry(entry)).rejects.toMatchObject({ code: 'PHARMACY_BATCHES_REQUIRED' });
  });

  it('adds concurrent local receipts without lost updates', async () => {
    await db.table(STORES.MENU).put(medicine());
    const first = await addInventoryEntry(pharmacyEntry({
      operationId: 'pharma-create', quantity: 10, invoice: 'FAC-QA-001',
      manufacturerBatchId: 'AMX-QA-2026-A', expiryDate: '2027-10-31'
    }));
    await Promise.all([
      addInventoryEntry(pharmacyEntry({
        operationId: 'pharma-concurrent-a', batchId: first.batch.id, quantity: 5, invoice: 'FAC-QA-002',
        manufacturerBatchId: 'AMX-QA-2026-A', expiryDate: '2027-10-31'
      })),
      addInventoryEntry(pharmacyEntry({
        operationId: 'pharma-concurrent-b', batchId: first.batch.id, quantity: 3, invoice: 'FAC-QA-003',
        manufacturerBatchId: 'AMX-QA-2026-A', expiryDate: '2027-10-31'
      }))
    ]);
    expect((await db.table(STORES.PRODUCT_BATCHES).get(first.batch.id)).stock).toBe(18);
    expect((await db.table(STORES.MENU).get('product-1')).stock).toBe(18);
  });
});

describe('pharmacy Cloud receipt authority', () => {
  const licenseDetails = {
    license_key: 'test-cloud-pharmacy',
    valid: true,
    plan_code: 'pro',
    features: { cloud_pos_sync: true, cloud_products_sync: true }
  };
  let previousLicenseDetails;

  beforeEach(async () => {
    await openTestTenantRuntime();
    vi.mocked(notifyProductsChanged).mockClear();
    previousLicenseDetails = useAppStore.getState().licenseDetails;
    useAppStore.setState({ appStatus: 'ready', licenseDetails });
    await db.table(STORES.MENU).put(medicine({
      syncStatus: 'synced', serverVersion: 1,
      lastSyncedAt: '2026-11-19T12:00:00.000Z', pendingOperationId: null
    }));
  });

  afterEach(() => {
    useAppStore.setState({ licenseDetails: previousLicenseDetails });
    closeTestTenantRuntime();
  });

  it('keeps a general pharmacy lot unavailable until its generic Cloud receipt is confirmed', async () => {
    const general = product({ stock: 0, batchManagement: { enabled: true }, expirationMode: 'STRICT',
      metadata: { pharmacy: { kind: 'other', status: 'pending' } } });
    await db.table(STORES.MENU).put(general);
    const entry = { operationId: 'cloud-general-entry', productId: general.id, quantity: 5, baseQuantity: 5,
      manufacturerBatchId: 'GENERAL', expiryDate: '2099-01-01' };
    const [receipt, retry] = await Promise.all([addInventoryEntry(entry), addInventoryEntry(entry)]);
    expect(receipt).toMatchObject({ pending: true, newStock: 0, batch: null });
    expect(retry).toMatchObject({ duplicate: true, pending: true });
    expect(notifyProductsChanged).not.toHaveBeenCalled();
    expect(await db.table(STORES.MENU).get(general.id)).toEqual(general);
    expect(await db.table(STORES.PRODUCT_BATCHES).count()).toBe(0);
    const rows = await db.table(POS_SYNC_STORES.OUTBOX).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toMatchObject({ cloudInventoryEntry: true, entry: { batchId: null, quantity: 5 } });
    expect(rows[0].payload.cloudPharmacyReceipt).toBeUndefined();
    const stagedEvent = await db.table(STORES.INVENTORY_EVENTS).get('inventory-entry:cloud-general-entry');
    expect(stagedEvent).toMatchObject({
      batchId: null, manufacturerBatchId: 'GENERAL', expiryDate: '2099-01-01',
      synced: false, syncDisposition: 'cloud_authoritative'
    });
    expect(stagedEvent.requestHash).toBe(JSON.stringify({ ...rows[0].payload.entry, occurredAt: null }));
    await expect(addInventoryEntry({ ...entry, operationId: 'new-entry' }))
      .rejects.toMatchObject({ code: 'PHARMACY_RECEIPT_PENDING' });

    // A pre-upgrade optimistic entry must block both payment paths while queued.
    await db.table(STORES.INVENTORY_EVENTS).update('inventory-entry:cloud-general-entry', { syncDisposition: 'actor_bound' });
    await expect(assertNoPendingGeneralPharmacyStock([general]))
      .rejects.toMatchObject({ code: 'PHARMACY_GENERAL_STOCK_SYNC_PENDING' });
    await markInventoryEntrySynced(entry.operationId);
    await expect(assertNoPendingGeneralPharmacyStock([general])).resolves.toBeUndefined();
  });

  it('stages a single immutable operation without exposing stock or creating a local batch', async () => {
    const request = pharmacyEntry({
      operationId: 'cloud-vi-receipt', quantity: 10, invoice: 'FAC-1',
      manufacturerBatchId: 'LOT-1', expiryDate: '2099-10-31'
    });
    const [receipt, retry] = await Promise.all([addInventoryEntry(request), addInventoryEntry(request)]);

    expect(receipt).toMatchObject({ pending: true, newStock: 0, batch: null });
    expect(retry).toMatchObject({ duplicate: true, pending: true });
    expect(notifyProductsChanged).not.toHaveBeenCalled();
    expect((await db.table(STORES.MENU).get('product-1')).stock).toBe(0);
    expect(await db.table(STORES.PRODUCT_BATCHES).count()).toBe(0);
    expect(await db.table(STORES.INVENTORY_EVENTS).count()).toBe(1);
    const rows = await db.table(POS_SYNC_STORES.OUTBOX).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toMatchObject({ cloudPharmacyReceipt: true, entry: { batchId: null, quantity: 10 } });
    await expect(addInventoryEntry({ ...request, operationId: 'another-receipt' }))
      .rejects.toMatchObject({ code: 'PHARMACY_RECEIPT_PENDING' });
    await expect(addInventoryEntry({ ...request, quantity: 9, baseQuantity: 9 }))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' });
  });

  it.each([
    ['local', { syncStatus: 'local', serverVersion: null, lastSyncedAt: null }],
    ['pending', { syncStatus: 'pending', serverVersion: 1, lastSyncedAt: '2026-11-19T12:00:00.000Z', pendingOperationId: 'product-sync-op' }],
    ['pending operation', { syncStatus: 'synced', serverVersion: 1, lastSyncedAt: '2026-11-19T12:00:00.000Z', pendingOperationId: 'product-sync-op' }],
    ['conflicted', { syncStatus: 'conflict', serverVersion: 1, lastSyncedAt: '2026-11-19T12:00:00.000Z' }]
  ])('does not stage a Cloud medicine receipt while the product is %s', async (_label, sync) => {
    const unreadyMedicine = medicine(sync);
    await db.table(STORES.MENU).put(unreadyMedicine);
    const request = pharmacyEntry({
      operationId: `unready-${_label}`, quantity: 5, invoice: 'FAC-UNREADY',
      manufacturerBatchId: 'UNREADY-LOT', expiryDate: '2099-10-31'
    });

    await expect(addInventoryEntry(request)).rejects.toMatchObject({ code: 'PHARMACY_PRODUCT_NOT_SYNCED' });
    expect(await db.table(STORES.INVENTORY_EVENTS).count()).toBe(0);
    expect(await db.table(POS_SYNC_STORES.OUTBOX).count()).toBe(0);
    expect(await db.table(STORES.PRODUCT_BATCHES).count()).toBe(0);
    expect(await db.table(STORES.MENU).get('product-1')).toMatchObject({ stock: 0, syncStatus: sync.syncStatus });
  });

  it('keeps an earlier pending operation identity available for verification after product sync regresses', async () => {
    const request = pharmacyEntry({
      operationId: 'cloud-pending-operation', quantity: 5, invoice: 'FAC-PENDING',
      manufacturerBatchId: 'PENDING-LOT', expiryDate: '2099-10-31'
    });
    const first = await addInventoryEntry(request);
    expect(first).toMatchObject({ success: true, pending: true, operationId: 'cloud-pending-operation' });

    await db.table(STORES.MENU).update('product-1', {
      syncStatus: 'local', lastSyncedAt: null, pendingOperationId: null
    });
    await expect(addInventoryEntry({ ...request, operationId: 'new-cloud-operation' }))
      .rejects.toMatchObject({ code: 'PHARMACY_RECEIPT_PENDING' });
    const retry = await addInventoryEntry(request);

    expect(retry).toMatchObject({ duplicate: true, pending: true, operationId: 'cloud-pending-operation' });
    expect(await db.table(STORES.INVENTORY_EVENTS).count()).toBe(1);
    expect(await db.table(POS_SYNC_STORES.OUTBOX).count()).toBe(1);
    expect(await db.table(POS_SYNC_STORES.OUTBOX).get('cloud-pending-operation')).toBeTruthy();
  });
});
