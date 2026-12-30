// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

const laboratoryCatalog = vi.hoisted(() => ({ list: vi.fn().mockResolvedValue([]) }));
vi.mock('../../pharmacy/laboratoryRepository', () => ({
  laboratoryRepository: { list: laboratoryCatalog.list }
}));

import {
  createEcommerceCatalogSyncService,
  ecommerceCatalogSyncServiceInternals
} from '../ecommerceCatalogSyncService';
import { createEcommerceAdminService } from '../ecommerceAdminService';

const adminState = () => ({
  licenseDetails: { license_key: 'PRO-LICENSE' },
  currentDeviceRole: 'admin',
  currentStaffUser: null,
  deviceFingerprint: 'device-1'
});

const portalResult = (overrides = {}) => ({
  success: true,
  plan: { code: 'pro_monthly', name: 'Lanzo Nube' },
  features: { cloudCatalogSource: true },
  portal: { id: 'portal-1', catalogRevision: 4 },
  ...overrides
});

const published = (id = 'product-1', overrides = {}) => ({
  id: `published-${id}`,
  localProductRef: id,
  publicName: `Public ${id}`,
  publicDescription: 'Descripción publicada',
  categoryName: 'Publicada',
  price: 25,
  imageUrl: null,
  sourceState: 'in_stock',
  sourceAvailable: true,
  stockSnapshot: 5,
  wholesaleEnabled: false,
  wholesaleTiers: [],
  isPublished: true,
  syncConfig: {
    name: 'source',
    description: 'manual',
    category: 'source',
    price: 'source',
    image: 'manual'
  },
  ...overrides
});

const local = (id = 'product-1', overrides = {}) => ({
  id,
  name: `Local ${id}`,
  description: 'Descripción local',
  categoryId: 'category-1',
  price: 25,
  imageUrl: 'https://example.com/product.jpg',
  trackStock: true,
  stock: 5,
  committedStock: 0,
  isActive: true,
  updatedAt: '2026-07-12T12:00:00.000Z',
  ...overrides
});

const outbox = () => ({
  rememberPortal: vi.fn().mockResolvedValue(true),
  getRememberedPortal: vi.fn().mockResolvedValue(null),
  enqueue: vi.fn().mockResolvedValue(1),
  list: vi.fn().mockResolvedValue({ entries: [], productRefs: [], fullReconcile: false }),
  acknowledge: vi.fn().mockResolvedValue(0),
  replacePending: vi.fn().mockResolvedValue(1),
  cleanup: vi.fn().mockResolvedValue(0)
});

const localSource = (productsById = new Map([['product-1', local()]])) => ({
  getProductsByIds: vi.fn().mockResolvedValue(productsById),
  getCategoriesByIds: vi.fn().mockResolvedValue(new Map([['category-1', { id: 'category-1', name: 'General' }]])),
  getBatchesByProductIds: vi.fn().mockResolvedValue(new Map())
});

const successResult = (catalogRevision = 5) => ({
  success: true,
  updatedCount: 1,
  skippedCount: 0,
  reviewCount: 0,
  staleCount: 0,
  conflictCount: 0,
  catalogRevision
});

const noTimer = () => ({
  setTimeoutFn: vi.fn().mockReturnValue(123),
  clearTimeoutFn: vi.fn(),
  random: () => 0.5
});

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const waitForCondition = async (predicate) => {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
  }
  throw new Error('Expected async condition was not reached');
};

afterEach(() => {
  vi.useRealTimers();
  laboratoryCatalog.list.mockReset();
  laboratoryCatalog.list.mockResolvedValue([]);
});

describe('ecommerceCatalogSyncService', () => {
  it('reconciles partial public pharmacy details and a renamed laboratory without composition', async () => {
    const product = local('product-1', {
      laboratoryId: 'lab-local', laboratory: 'Nombre antiguo',
      activeSubstance: 'Paracetamol', concentration: '500 mg', presentation: 'Caja con 20 tabletas',
      metadata: { pharmacy: { kind: 'medicine', status: 'confirmed', fraction: 'VI', dosageForm: 'Tableta' } }
    });
    laboratoryCatalog.list.mockResolvedValueOnce([{
      id: 'lab-cloud', clientIds: ['lab-local'], name: 'Laboratorio actualizado',
      syncStatus: 'synced', serverVersion: 1, updatedAt: '2026-12-03T12:00:00.000Z'
    }]);
    const syncBatch = vi.fn().mockResolvedValue(successResult());
    const service = createEcommerceCatalogSyncService({
      getState: () => ({ ...adminState(), companyProfile: { business_type: ['farmacia'] } }),
      getPortal: vi.fn().mockResolvedValue(portalResult()),
      getPublishedProducts: vi.fn().mockResolvedValue({ success: true, products: [published()] }),
      syncBatch,
      localSource: localSource(new Map([['product-1', product]])),
      outbox: outbox()
    });

    await service.syncNow({ fullReconcile: true });

    expect(laboratoryCatalog.list).toHaveBeenCalledWith({ includeArchived: true });
    expect(syncBatch.mock.calls[0][0].projections[0].pharmacyDetails).toEqual({
      laboratory: 'Laboratorio actualizado', activeSubstance: 'Paracetamol',
      concentration: '500 mg', dosageForm: 'Tableta', presentation: 'Caja con 20 tabletas'
    });
    expect(syncBatch.mock.calls[0][0].projections[0].pharmacyDetails).not.toHaveProperty('fraction');
    expect(syncBatch.mock.calls[0][0].projections[0].pharmacyDetails).not.toHaveProperty('composition');
  });

  it('does not execute cloud autosync for FREE', async () => {
    const syncBatch = vi.fn();
    const service = createEcommerceCatalogSyncService({
      getState: adminState,
      getPortal: vi.fn().mockResolvedValue(portalResult({
        plan: { code: 'free_trial', name: 'Plan Free' },
        features: { cloudCatalogSource: false }
      })),
      getPublishedProducts: vi.fn(),
      syncBatch,
      localSource: localSource(),
      outbox: outbox()
    });

    const result = await service.syncNow({ fullReconcile: true });
    expect(result.state).toBe('manual');
    expect(syncBatch).not.toHaveBeenCalled();
  });

  it('consolidates twenty rapid events into one batch execution', async () => {
    const scheduledTimers = [];
    const syncBatch = vi.fn().mockResolvedValue(successResult());
    const clearTimeoutFn = vi.fn();
    const service = createEcommerceCatalogSyncService({
      getState: adminState,
      getPortal: vi.fn().mockResolvedValue(portalResult()),
      getPublishedProducts: vi.fn().mockResolvedValue({ success: true, products: [published()] }),
      syncBatch,
      localSource: localSource(),
      outbox: outbox(),
      debounceMs: 100,
      setTimeoutFn: (callback, delay) => {
        scheduledTimers.push({ callback, delay });
        return scheduledTimers.length;
      },
      clearTimeoutFn
    });

    for (let index = 0; index < 20; index += 1) {
      service.scheduleSync({ productIds: ['product-1'], reason: `event-${index}` });
    }

    expect(scheduledTimers).toHaveLength(20);
    expect(scheduledTimers[19].delay).toBe(100);
    expect(clearTimeoutFn).toHaveBeenCalledTimes(19);
    scheduledTimers[19].callback();
    await waitForCondition(() => syncBatch.mock.calls.length === 1);
    await flush();

    expect(syncBatch).toHaveBeenCalledTimes(1);
    expect(syncBatch.mock.calls[0][0].projections).toHaveLength(1);
  });

  it('runs one consolidated repetition when an event arrives during single-flight', async () => {
    let resolveFirst;
    const firstResult = new Promise((resolve) => { resolveFirst = resolve; });
    const syncBatch = vi.fn()
      .mockReturnValueOnce(firstResult)
      .mockResolvedValueOnce(successResult(6));
    const service = createEcommerceCatalogSyncService({
      getState: adminState,
      getPortal: vi.fn().mockResolvedValue(portalResult()),
      getPublishedProducts: vi.fn().mockResolvedValue({ success: true, products: [published()] }),
      syncBatch,
      localSource: localSource(),
      outbox: outbox()
    });

    const active = service.syncNow({ productIds: ['product-1'], fullReconcile: false });
    await waitForCondition(() => syncBatch.mock.calls.length === 1);
    service.scheduleSync({ productIds: ['product-1'], reason: 'during-flight' });
    resolveFirst(successResult());
    await active;

    expect(syncBatch).toHaveBeenCalledTimes(2);
  });

  it('coalesces duplicate ids and sends only public operational projections', async () => {
    const syncBatch = vi.fn().mockResolvedValue(successResult());
    const service = createEcommerceCatalogSyncService({
      getState: adminState,
      getPortal: vi.fn().mockResolvedValue(portalResult()),
      getPublishedProducts: vi.fn().mockResolvedValue({ success: true, products: [published()] }),
      syncBatch,
      localSource: localSource(),
      outbox: outbox()
    });

    await service.syncNow({
      productIds: ['product-1', 'product-1', 'product-1'],
      fullReconcile: false
    });

    const [projection] = syncBatch.mock.calls[0][0].projections;
    expect(projection).toMatchObject({
      publishedProductId: 'published-product-1',
      localProductRef: 'product-1',
      sourceRevision: `timestamp:${Date.parse('2026-07-12T12:00:00.000Z')}`,
      sourceState: 'in_stock',
      sourceAvailable: true,
      fields: { name: 'Local product-1', category: 'General', price: 25 }
    });
    expect(JSON.stringify(projection)).not.toMatch(/cost|supplier|provider|customer|token|license/i);
  });

  it('does not send source_missing or change availability when product reads fail', async () => {
    const queue = outbox();
    const source = localSource();
    source.getProductsByIds.mockRejectedValue(new Error('IndexedDB unavailable'));
    const syncBatch = vi.fn();
    const service = createEcommerceCatalogSyncService({
      getState: adminState,
      getPortal: vi.fn().mockResolvedValue(portalResult()),
      getPublishedProducts: vi.fn().mockResolvedValue({ success: true, products: [published()] }),
      syncBatch,
      localSource: source,
      outbox: queue,
      ...noTimer()
    });

    const result = await service.syncNow({ productIds: ['product-1'], fullReconcile: false });

    expect(result).toMatchObject({
      state: 'pending',
      code: 'ECOMMERCE_CATALOG_LOCAL_PRODUCTS_READ_FAILED'
    });
    expect(syncBatch).not.toHaveBeenCalled();
    expect(queue.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      productRefs: ['product-1'],
      fullReconcile: false
    }));
  });

  it('keeps availability unchanged when a local cache read does not contain the product', async () => {
    const syncBatch = vi.fn().mockResolvedValue({ ...successResult(4), reviewCount: 1 });
    const service = createEcommerceCatalogSyncService({
      getState: adminState,
      getPortal: vi.fn().mockResolvedValue(portalResult()),
      getPublishedProducts: vi.fn().mockResolvedValue({ success: true, products: [published()] }),
      syncBatch,
      localSource: localSource(new Map()),
      outbox: outbox()
    });

    await service.syncNow({ fullReconcile: true });
    expect(syncBatch.mock.calls[0][0].projections[0]).toMatchObject({
      publishedProductId: 'published-product-1',
      sourceRevision: null,
      sourceState: 'source_missing',
      sourceAvailable: false,
      stockSnapshot: null,
      fields: {}
    });
  });

  it('keeps an inactive pharmacy source in review without publishing inventory as available', async () => {
    const product = local('product-1', {
      isActive: false,
      laboratoryId: 'lab-inactive',
      serverVersion: 9
    });
    laboratoryCatalog.list.mockResolvedValue([{
      id: 'lab-inactive', name: 'Lab vigente', syncStatus: 'synced', serverVersion: 1
    }]);
    const syncBatch = vi.fn().mockResolvedValue({ ...successResult(5), reviewCount: 1 });
    const service = createEcommerceCatalogSyncService({
      getState: () => ({ ...adminState(), companyProfile: { business_type: ['farmacia'] } }),
      getPortal: vi.fn().mockResolvedValue(portalResult()),
      getPublishedProducts: vi.fn().mockResolvedValue({ success: true, products: [published()] }),
      syncBatch,
      localSource: localSource(new Map([['product-1', product]])),
      outbox: outbox()
    });

    const result = await service.syncNow({ fullReconcile: true, reason: 'inactive-source' });

    expect(syncBatch.mock.calls[0][0].projections[0]).toMatchObject({
      sourceRevision: 'version:9',
      sourceState: 'inactive_source',
      sourceAvailable: false,
      stockSnapshot: null,
      pharmacyDetails: { laboratory: 'Lab vigente' }
    });
    expect(result).toMatchObject({ state: 'review', reviewCount: 1 });
  });

  it('does not erase a linked category when the category read fails', async () => {
    const source = localSource();
    source.getCategoriesByIds.mockRejectedValue(new Error('category db failed'));
    const syncBatch = vi.fn().mockResolvedValue(successResult());
    const service = createEcommerceCatalogSyncService({
      getState: adminState,
      getPortal: vi.fn().mockResolvedValue(portalResult()),
      getPublishedProducts: vi.fn().mockResolvedValue({ success: true, products: [published()] }),
      syncBatch,
      localSource: source,
      outbox: outbox()
    });

    await service.syncNow({ fullReconcile: true });
    const fields = syncBatch.mock.calls[0][0].projections[0].fields;
    expect(fields).toMatchObject({ name: 'Local product-1', price: 25 });
    expect(fields).not.toHaveProperty('category');
  });

  it('keeps batch read failures as unverified without inventing stock zero', async () => {
    const source = localSource(new Map([['product-1', local('product-1', {
      batchManagement: { enabled: true },
      expirationMode: 'BATCH'
    })]]));
    source.getBatchesByProductIds.mockRejectedValue(new Error('batch db failed'));
    const syncBatch = vi.fn().mockResolvedValue({ ...successResult(4), reviewCount: 1 });
    const service = createEcommerceCatalogSyncService({
      getState: adminState,
      getPortal: vi.fn().mockResolvedValue(portalResult()),
      getPublishedProducts: vi.fn().mockResolvedValue({ success: true, products: [published()] }),
      syncBatch,
      localSource: source,
      outbox: outbox()
    });

    await service.syncNow({ fullReconcile: true });
    expect(syncBatch.mock.calls[0][0].projections[0]).toMatchObject({
      sourceState: 'unverified',
      sourceAvailable: null,
      stockSnapshot: null
    });
  });

  it('queues a portal timeout even when navigator reports online', async () => {
    const queue = outbox();
    const timers = noTimer();
    const service = createEcommerceCatalogSyncService({
      getState: adminState,
      getPortal: vi.fn().mockResolvedValue({
        success: false,
        code: 'ETIMEDOUT',
        message: 'request timed out'
      }),
      getPublishedProducts: vi.fn(),
      syncBatch: vi.fn(),
      localSource: localSource(),
      outbox: queue,
      ...timers
    });

    const result = await service.syncNow({ productIds: ['product-1'], fullReconcile: false });
    expect(result.state).toBe('pending');
    expect(queue.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      portalId: null,
      productRefs: ['product-1']
    }));
    expect(timers.setTimeoutFn).toHaveBeenCalled();
  });

  it('queues a transient published-product list failure with the authorized portal', async () => {
    const queue = outbox();
    const service = createEcommerceCatalogSyncService({
      getState: adminState,
      getPortal: vi.fn().mockResolvedValue(portalResult()),
      getPublishedProducts: vi.fn().mockResolvedValue({
        success: false,
        status: 503,
        code: 'SERVICE_UNAVAILABLE'
      }),
      syncBatch: vi.fn(),
      localSource: localSource(),
      outbox: queue,
      ...noTimer()
    });

    await service.syncNow({ productIds: ['product-1'], fullReconcile: false });
    expect(queue.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      portalId: 'portal-1',
      productRefs: ['product-1']
    }));
  });

  it('retains only unconfirmed refs after a transient failure in the second chunk', async () => {
    const products = Array.from({ length: 201 }, (_, index) => published(`product-${index}`));
    const localProducts = new Map(products.map((item, index) => [
      item.localProductRef,
      local(item.localProductRef, { updatedAt: `2026-07-12T12:${String(index % 60).padStart(2, '0')}:00.000Z` })
    ]));
    const queue = outbox();
    queue.list.mockResolvedValue({
      entries: [{ key: 'queued-all', scopeHash: 'scope', portalId: 'portal-1' }],
      productRefs: products.map((item) => item.localProductRef),
      fullReconcile: false
    });
    const syncBatch = vi.fn()
      .mockResolvedValueOnce(successResult(5))
      .mockResolvedValueOnce({ success: false, status: 503, code: 'PGRST503' });
    const service = createEcommerceCatalogSyncService({
      getState: adminState,
      getPortal: vi.fn().mockResolvedValue(portalResult()),
      getPublishedProducts: vi.fn().mockResolvedValue({ success: true, products }),
      syncBatch,
      localSource: localSource(localProducts),
      outbox: queue,
      ...noTimer()
    });

    await service.syncNow({ fullReconcile: false });

    expect(syncBatch).toHaveBeenCalledTimes(2);
    expect(queue.replacePending).toHaveBeenCalledWith(expect.objectContaining({
      productRefs: expect.any(Array),
      fullReconcile: false
    }));
    const remaining = queue.replacePending.mock.calls[0][0].productRefs;
    expect(remaining).toHaveLength(1);
    expect(queue.acknowledge).not.toHaveBeenCalled();
  });

  it('does not enqueue non-retryable failures into a loop', async () => {
    const queue = outbox();
    const timers = noTimer();
    const service = createEcommerceCatalogSyncService({
      getState: adminState,
      getPortal: vi.fn().mockResolvedValue(portalResult()),
      getPublishedProducts: vi.fn().mockResolvedValue({ success: true, products: [published()] }),
      syncBatch: vi.fn().mockResolvedValue({
        success: false,
        code: 'ECOMMERCE_CATALOG_SYNC_INVALID_PAYLOAD'
      }),
      localSource: localSource(),
      outbox: queue,
      ...timers
    });

    const result = await service.syncNow({ fullReconcile: true });
    expect(result.state).toBe('error');
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(queue.replacePending).not.toHaveBeenCalled();
    expect(timers.setTimeoutFn).not.toHaveBeenCalled();
    expect(queue.acknowledge).toHaveBeenCalledWith(expect.objectContaining({
      portalId: 'portal-1'
    }));
  });

  it('acknowledges queued entries only after every chunk succeeds', async () => {
    const queue = outbox();
    queue.list.mockResolvedValue({
      entries: [{ key: 'queued' }],
      productRefs: ['product-1'],
      fullReconcile: false
    });
    const service = createEcommerceCatalogSyncService({
      getState: adminState,
      getPortal: vi.fn().mockResolvedValue(portalResult()),
      getPublishedProducts: vi.fn().mockResolvedValue({ success: true, products: [published()] }),
      syncBatch: vi.fn().mockResolvedValue(successResult()),
      localSource: localSource(),
      outbox: queue
    });

    await service.syncNow({ fullReconcile: false });
    expect(queue.acknowledge).toHaveBeenCalledWith(expect.objectContaining({
      scopeIdentity: expect.any(String),
      portalId: 'portal-1',
      entries: [{ key: 'queued' }]
    }));
  });

  it('cancels retry backoff when the license/staff context changes', async () => {
    const queue = outbox();
    const timers = noTimer();
    const service = createEcommerceCatalogSyncService({
      getState: adminState,
      getPortal: vi.fn().mockResolvedValue({ success: false, status: 504 }),
      getPublishedProducts: vi.fn(),
      syncBatch: vi.fn(),
      localSource: localSource(),
      outbox: queue,
      ...timers
    });

    await service.syncNow({ fullReconcile: true });
    service.invalidateContext();
    expect(timers.clearTimeoutFn).toHaveBeenCalledWith(123);
  });

  it('queues changes after a new runtime starts completely offline', async () => {
    const queue = outbox();
    queue.getRememberedPortal.mockResolvedValue('portal-1');
    const getPortal = vi.fn();
    const service = createEcommerceCatalogSyncService({
      getState: adminState,
      getPortal,
      getPublishedProducts: vi.fn(),
      syncBatch: vi.fn(),
      localSource: localSource(),
      outbox: queue,
      online: () => false,
      ...noTimer()
    });

    const result = await service.syncNow({
      productIds: ['product-1'],
      fullReconcile: false,
      reason: 'offline-after-reload'
    });

    expect(result.state).toBe('pending');
    expect(getPortal).not.toHaveBeenCalled();
    expect(queue.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      portalId: 'portal-1',
      productRefs: ['product-1'],
      fullReconcile: false
    }));
  });
});

describe('catalog source revisions', () => {
  it('uses the greatest source revision without summing independent counters', () => {
    expect(ecommerceCatalogSyncServiceInternals.normalizeSourceRevision(
      { serverVersion: '9007199254740993' },
      [{ serverVersion: '9007199254740994' }]
    )).toBe('version:9007199254740994');
    expect(ecommerceCatalogSyncServiceInternals.normalizeSourceRevision(
      { serverVersion: 4, updatedAt: '2026-11-20T12:00:00.000Z' },
      [{ serverVersion: 90, updatedAt: '2026-11-20T13:00:00.000Z' }]
    )).toBe(`version:${Date.parse('2026-11-20T13:00:00.000Z')}`);
    expect(ecommerceCatalogSyncServiceInternals.normalizeSourceRevision({
      serverVersion: 5, updatedAt: '2026-11-20T14:00:00.000Z'
    })).toBe(`version:${Date.parse('2026-11-20T14:00:00.000Z')}`);
  });

  it('keeps pharmacy commerce revisions on the product while tracking laboratory revisions independently', async () => {
    const product = local('product-1', {
      serverVersion: 30,
      updatedAt: '2026-11-20T12:00:00.000Z',
      laboratoryId: 'lab-canonical',
      batchManagement: { enabled: true }
    });
    const batch = {
      id: 'batch-1', productId: 'product-1', serverVersion: 40,
      updatedAt: '2026-11-20T13:00:00.000Z', stock: 5, isActive: true, status: 'active'
    };
    const lab = {
      id: 'lab-canonical', name: 'Lab MUSE QA', syncStatus: 'synced', serverVersion: 1,
      updatedAt: '2026-11-20T14:00:00.000Z'
    };
    laboratoryCatalog.list.mockResolvedValue([lab]);
    const source = localSource(new Map([['product-1', product]]));
    source.getBatchesByProductIds.mockResolvedValue(new Map([['product-1', [batch]]]));
    const syncBatch = vi.fn().mockResolvedValue(successResult(65));
    let portalRevision = 64;
    const legacySourceRevisionOrder = 1_795_124_392_816;
    const service = createEcommerceCatalogSyncService({
      getState: () => ({ ...adminState(), companyProfile: { business_type: ['farmacia'] } }),
      getPortal: vi.fn().mockImplementation(() => portalResult({
        portal: { id: 'portal-1', catalogRevision: portalRevision }
      })),
      getPublishedProducts: vi.fn().mockResolvedValue({ success: true, products: [published('product-1', {
        sourceRevision: `version:${legacySourceRevisionOrder}`,
        sourceRevisionOrder: legacySourceRevisionOrder,
        publicConfigurationMode: 'simple_override',
        businessCapabilityStatus: 'compatible',
        businessCapabilityReason: null,
        wholesaleEnabled: true,
        wholesaleTiers: [{ sourceTierRef: 'tier-1', minQuantity: 2, unitPrice: 20 }]
      })] }),
      syncBatch,
      localSource: source,
      outbox: outbox()
    });

    await service.syncNow({ fullReconcile: true, reason: 'runtime-context-ready' });
    const first = syncBatch.mock.calls[0][0];
    expect(first.projections[0]).toMatchObject({
      sourceRevision: 'version:30',
      pharmacySourceRevision: {
        productRevision: 'version:30',
        laboratoryId: 'lab-canonical',
        laboratoryRevision: 'version:1'
      },
      pharmacyDetails: { laboratory: 'Lab MUSE QA' }
    });
    expect(Number(first.projections[0].sourceRevision.slice('version:'.length)))
      .toBeLessThan(legacySourceRevisionOrder);

    portalRevision = 65;
    laboratoryCatalog.list.mockResolvedValueOnce([{
      ...lab, name: 'Lab MUSE QA Renombrado', serverVersion: 2,
      updatedAt: '2026-11-21T14:00:00.000Z'
    }]);
    await service.syncNow({ fullReconcile: true, reason: 'laboratory-confirmed' });
    const second = syncBatch.mock.calls[1][0];
    expect(second.projections[0].sourceRevision).toBe(first.projections[0].sourceRevision);
    expect(second.projections[0].pharmacySourceRevision).toEqual({
      productRevision: 'version:30',
      laboratoryId: 'lab-canonical',
      laboratoryRevision: 'version:2'
    });
    expect(second.projections[0].pharmacyDetails.laboratory).toBe('Lab MUSE QA Renombrado');
    expect(second.projections[0].fields).toEqual(first.projections[0].fields);
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
    expect(second.expectedCatalogRevision).toBe(65);
    expect(service.getStatus()).toMatchObject({ state: 'synced', catalogRevision: 65 });
  });

  it('keeps a legitimate stock update when the laboratory is renamed concurrently', async () => {
    const product = local('product-1', {
      serverVersion: 30,
      updatedAt: '2026-11-20T12:00:00.000Z',
      laboratoryId: 'lab-canonical',
      batchManagement: { enabled: true }
    });
    laboratoryCatalog.list.mockResolvedValue([{
      id: 'lab-canonical', name: 'Lab MUSE QA', syncStatus: 'synced', serverVersion: 1,
      updatedAt: '2026-11-20T14:00:00.000Z'
    }]);
    const source = localSource(new Map([['product-1', product]]));
    const batch = {
      id: 'batch-1', productId: 'product-1', serverVersion: 40,
      updatedAt: '2026-11-20T13:00:00.000Z', stock: 5, isActive: true, status: 'active'
    };
    source.getBatchesByProductIds.mockResolvedValue(new Map([['product-1', [{
      ...batch
    }]]]));
    const syncBatch = vi.fn().mockResolvedValue(successResult(66));
    const service = createEcommerceCatalogSyncService({
      getState: () => ({ ...adminState(), companyProfile: { business_type: ['farmacia'] } }),
      getPortal: vi.fn().mockResolvedValue(portalResult()),
      getPublishedProducts: vi.fn().mockResolvedValue({ success: true, products: [published()] }),
      syncBatch,
      localSource: source,
      outbox: outbox()
    });

    const first = await service.syncNow({ fullReconcile: true, reason: 'initial' });
    expect(first.state).toBe('synced');

    product.stock = 7;
    product.price = 33;
    product.serverVersion = 31;
    source.getBatchesByProductIds.mockResolvedValueOnce(new Map([['product-1', [{
      ...batch, stock: 7, serverVersion: 41,
      updatedAt: '2026-11-21T13:00:00.000Z'
    }]]]));
    laboratoryCatalog.list.mockResolvedValueOnce([{
      id: 'lab-canonical', name: 'Lab MUSE QA Renombrado', syncStatus: 'synced', serverVersion: 2,
      updatedAt: '2026-11-21T14:00:00.000Z'
    }]);
    await service.syncNow({ fullReconcile: true, reason: 'lab-and-stock-confirmed' });

    expect(syncBatch.mock.calls[1][0].projections[0]).toMatchObject({
      sourceRevision: 'version:31',
      pharmacySourceRevision: {
        productRevision: 'version:31',
        laboratoryId: 'lab-canonical',
        laboratoryRevision: 'version:2'
      },
      stockSnapshot: 7,
      sourceAvailable: true,
      fields: { price: 33 },
      pharmacyDetails: { laboratory: 'Lab MUSE QA Renombrado' }
    });
  });

  it('advances the pharmacy source revision when its laboratory dependency is replaced or removed', async () => {
    const product = local('product-1', {
      serverVersion: 30,
      updatedAt: '2026-11-20T12:00:00.000Z',
      laboratoryId: 'lab-one'
    });
    laboratoryCatalog.list.mockResolvedValue([
      { id: 'lab-one', name: 'Lab Uno', syncStatus: 'synced', serverVersion: 8 },
      { id: 'lab-two', name: 'Lab Dos', syncStatus: 'synced', serverVersion: 1 }
    ]);
    const syncBatch = vi.fn().mockResolvedValue(successResult());
    const service = createEcommerceCatalogSyncService({
      getState: () => ({ ...adminState(), companyProfile: { business_type: ['farmacia'] } }),
      getPortal: vi.fn().mockResolvedValue(portalResult()),
      getPublishedProducts: vi.fn().mockResolvedValue({ success: true, products: [published()] }),
      syncBatch,
      localSource: localSource(new Map([['product-1', product]])),
      outbox: outbox()
    });

    await service.syncNow({ fullReconcile: true, reason: 'initial' });
    product.laboratoryId = 'lab-two';
    product.serverVersion = 31;
    await service.syncNow({ fullReconcile: true, reason: 'laboratory-replaced' });
    product.laboratoryId = null;
    product.laboratory = null;
    product.serverVersion = 32;
    await service.syncNow({ fullReconcile: true, reason: 'laboratory-removed' });

    expect(syncBatch.mock.calls.map(([request]) => request.projections[0].sourceRevision))
      .toEqual(['version:30', 'version:31', 'version:32']);
    expect(syncBatch.mock.calls[1][0].projections[0].pharmacyDetails.laboratory).toBe('Lab Dos');
    expect(syncBatch.mock.calls[2][0].projections[0].pharmacyDetails).toBeNull();
  });

  it('sends current commercial and pharmacy fields through the v3 client RPC', async () => {
    const legacySourceRevisionOrder = 1_795_124_392_816;
    const product = local('product-1', {
      serverVersion: 3,
      updatedAt: '2026-11-20T12:00:00.000Z',
      laboratoryId: 'lab-canonical',
      price: 999,
      stock: 999,
      activeSubstance: 'Paracetamol',
      concentration: '500 mg',
      presentation: 'Caja con 20 tabletas',
      metadata: { pharmacy: { dosageForm: 'Tableta' } }
    });
    laboratoryCatalog.list.mockResolvedValue([{
      id: 'lab-canonical', name: 'Lab MUSE QA', syncStatus: 'synced', serverVersion: 1,
      updatedAt: '2026-11-20T13:00:00.000Z'
    }]);
    const rpc = vi.fn().mockResolvedValue({
      data: {
        success: true,
        updatedCount: 1,
        skippedCount: 0,
        reviewCount: 0,
        staleCount: 0,
        conflictCount: 0,
        catalogRevision: 65,
        results: [{ status: 'updated', publishedProductId: 'published-product-1' }]
      },
      error: null
    });
    const adminService = createEcommerceAdminService({
      rpc,
      isConfigured: () => true,
      isOnline: () => true,
      getLicenseDetails: () => ({ license_key: 'PRO-LICENSE', device_role: 'admin' }),
      buildAuthContext: vi.fn().mockResolvedValue({
        licenseKey: 'PRO-LICENSE', deviceFingerprint: 'device-1', securityToken: 'session-secret'
      })
    });
    const service = createEcommerceCatalogSyncService({
      getState: () => ({ ...adminState(), companyProfile: { business_type: ['farmacia'] } }),
      getPortal: vi.fn().mockResolvedValue(portalResult()),
      getPublishedProducts: vi.fn().mockResolvedValue({ success: true, products: [published('product-1', {
        sourceRevision: `version:${legacySourceRevisionOrder}`,
        sourceRevisionOrder: legacySourceRevisionOrder,
        publicConfigurationMode: 'simple_override',
        businessCapabilityStatus: 'compatible',
        businessCapabilityReason: null,
        wholesaleEnabled: true,
        wholesaleTiers: [{ sourceTierRef: 'tier-1', minQuantity: 2, unitPrice: 20 }]
      })] }),
      syncBatch: adminService.syncPublishedCatalog,
      localSource: localSource(new Map([['product-1', product]])),
      outbox: outbox()
    });

    const result = await service.syncNow({ fullReconcile: true, reason: 'runtime-context-ready' });

    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls[0][0]).toBe('ecommerce_admin_sync_published_catalog_v3');
    expect(rpc.mock.calls[0][1]).toMatchObject({
      p_expected_catalog_revision: 4,
      p_projections: [expect.objectContaining({
        publishedProductId: 'published-product-1',
        sourceRevision: 'version:3',
        pharmacyDetails: {
          laboratory: 'Lab MUSE QA', activeSubstance: 'Paracetamol',
          concentration: '500 mg', dosageForm: 'Tableta', presentation: 'Caja con 20 tabletas'
        },
        fields: {
          name: 'Local product-1', description: 'Descripción local',
          category: 'General', price: 999, image: 'https://example.com/product.jpg'
        },
        stockSnapshot: 999,
        sourceState: 'in_stock',
        sourceAvailable: true,
        configuration: expect.any(Object),
        configurationSourceRevision: expect.stringMatching(/^configuration:/),
        publicConfigurationMode: 'simple_override',
      })]
    });
    expect(rpc.mock.calls[0][1].p_projections[0]).not.toHaveProperty('pharmacyDetailsOnly');
    expect(result).toMatchObject({ state: 'synced', catalogRevision: 65, reviewCount: 0 });
  });

  it('keeps an unconfirmed pharmacy laboratory pending and publishes only after Cloud confirmation', async () => {
    const queue = outbox();
    const product = local('product-1', { laboratoryId: 'lab-local' });
    laboratoryCatalog.list.mockResolvedValue([{
      id: 'lab-local', name: 'Nombre nuevo aún local', syncStatus: 'pending', serverVersion: 1,
      updatedAt: '2026-12-03T12:00:00.000Z'
    }]);
    const syncBatch = vi.fn().mockResolvedValue(successResult(66));
    const service = createEcommerceCatalogSyncService({
      getState: () => ({ ...adminState(), companyProfile: { business_type: ['farmacia'] } }),
      getPortal: vi.fn().mockResolvedValue(portalResult()),
      getPublishedProducts: vi.fn().mockResolvedValue({ success: true, products: [published()] }),
      syncBatch,
      localSource: localSource(new Map([['product-1', product]])),
      outbox: queue,
      ...noTimer()
    });

    const pending = await service.syncNow({ fullReconcile: true, reason: 'laboratory-local-edit' });
    expect(pending).toMatchObject({ state: 'pending', code: 'ECOMMERCE_CATALOG_LABORATORY_NOT_CONFIRMED' });
    expect(syncBatch).not.toHaveBeenCalled();
    expect(queue.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      productRefs: [], fullReconcile: true
    }));

    laboratoryCatalog.list.mockResolvedValueOnce([{
      id: 'lab-local', name: 'Nombre nuevo confirmado', syncStatus: 'synced', serverVersion: 2,
      updatedAt: '2026-12-03T12:01:00.000Z'
    }]);
    const accepted = await service.syncNow({ fullReconcile: true, reason: 'laboratory-cloud-confirmed' });
    expect(syncBatch).toHaveBeenCalledTimes(1);
    expect(syncBatch.mock.calls[0][0].projections[0].pharmacyDetails.laboratory)
      .toBe('Nombre nuevo confirmado');
    expect(accepted).toMatchObject({ state: 'synced', catalogRevision: 66 });
  });

  it('bounds recoverable retries and resumes when the Cloud laboratory confirmation arrives', async () => {
    const queue = outbox();
    queue.list.mockResolvedValue({
      entries: [{ key: 'pending-lab-projection' }],
      productRefs: ['product-1'],
      fullReconcile: true
    });
    const scheduled = [];
    const product = local('product-1', { laboratoryId: 'lab-local' });
    laboratoryCatalog.list.mockResolvedValue([{
      id: 'lab-local', name: 'Nombre aún local', syncStatus: 'pending', serverVersion: 1,
      updatedAt: '2026-12-03T12:00:00.000Z'
    }]);
    const syncBatch = vi.fn().mockResolvedValue(successResult(67));
    const service = createEcommerceCatalogSyncService({
      getState: () => ({ ...adminState(), companyProfile: { business_type: ['farmacia'] } }),
      getPortal: vi.fn().mockResolvedValue(portalResult()),
      getPublishedProducts: vi.fn().mockResolvedValue({ success: true, products: [published()] }),
      syncBatch,
      localSource: localSource(new Map([['product-1', product]])),
      outbox: queue,
      setTimeoutFn: (callback, delay) => {
        scheduled.push({ callback, delay });
        return scheduled.length;
      },
      clearTimeoutFn: vi.fn(),
      random: () => 0.5
    });

    await service.syncNow({ fullReconcile: true, reason: 'laboratory-local-edit' });
    expect(scheduled.map((timer) => timer.delay)).toEqual([2_000]);

    for (let retry = 0; retry < 5; retry += 1) {
      scheduled[retry].callback();
      await waitForCondition(() => queue.enqueue.mock.calls.length === retry + 2);
    }
    expect(scheduled.map((timer) => timer.delay)).toEqual([2_000, 5_000, 15_000, 30_000, 60_000]);
    expect(queue.enqueue).toHaveBeenCalledTimes(6);
    expect(service.getStatus()).toMatchObject({
      state: 'pending', code: 'ECOMMERCE_CATALOG_LABORATORY_NOT_CONFIRMED'
    });

    laboratoryCatalog.list.mockResolvedValueOnce([{
      id: 'lab-local', name: 'Nombre Cloud confirmado', syncStatus: 'synced', serverVersion: 2,
      updatedAt: '2026-12-03T12:01:00.000Z'
    }]);
    const accepted = await service.scheduleSync({
      fullReconcile: true, reason: 'laboratory-cloud-confirmed', immediate: true
    });
    expect(syncBatch).toHaveBeenCalledTimes(1);
    expect(accepted).toMatchObject({ state: 'synced', catalogRevision: 67 });
    expect(syncBatch.mock.calls[0][0].projections[0].pharmacyDetails.laboratory)
      .toBe('Nombre Cloud confirmado');
  });
});

describe('catalog sync idempotency signature', () => {
  const projection = (overrides = {}) => ({
    publishedProductId: 'published-1',
    localProductRef: 'product-1',
    sourceRevision: 'version:10',
    sourceState: 'in_stock',
    sourceAvailable: true,
    stockSnapshot: 5,
    fields: {
      name: 'Producto',
      description: null,
      category: 'General',
      price: 50,
      image: null
    },
    ...overrides
  });

  it('changes the key when only stock changes', async () => {
    const first = await ecommerceCatalogSyncServiceInternals.buildBatchIdempotencyKey({
      portalId: 'portal-1',
      projections: [projection()]
    });
    const second = await ecommerceCatalogSyncServiceInternals.buildBatchIdempotencyKey({
      portalId: 'portal-1',
      projections: [projection({ stockSnapshot: 4 })]
    });
    expect(second).not.toBe(first);
  });

  it('changes the key when only price changes', async () => {
    const first = await ecommerceCatalogSyncServiceInternals.buildBatchIdempotencyKey({
      portalId: 'portal-1',
      projections: [projection()]
    });
    const second = await ecommerceCatalogSyncServiceInternals.buildBatchIdempotencyKey({
      portalId: 'portal-1',
      projections: [projection({ fields: { ...projection().fields, price: 55 } })]
    });
    expect(second).not.toBe(first);
  });

  it('changes the key when the public laboratory snapshot changes', async () => {
    const first = await ecommerceCatalogSyncServiceInternals.buildBatchIdempotencyKey({
      portalId: 'portal-1',
      projections: [projection({ pharmacyDetails: { laboratory: 'Pisa' } })]
    });
    const second = await ecommerceCatalogSyncServiceInternals.buildBatchIdempotencyKey({
      portalId: 'portal-1',
      projections: [projection({ pharmacyDetails: { laboratory: 'Laboratorio Pisa' } })]
    });

    expect(second).not.toBe(first);
  });

  it('keeps the same key for semantically identical objects with different property order', async () => {
    const reordered = {
      fields: {
        image: null,
        price: 50,
        category: 'General',
        description: null,
        name: 'Producto'
      },
      stockSnapshot: 5,
      sourceAvailable: true,
      sourceState: 'in_stock',
      sourceRevision: 'version:10',
      localProductRef: 'product-1',
      publishedProductId: 'published-1'
    };
    const first = await ecommerceCatalogSyncServiceInternals.buildBatchIdempotencyKey({
      portalId: 'portal-1',
      projections: [projection()]
    });
    const second = await ecommerceCatalogSyncServiceInternals.buildBatchIdempotencyKey({
      portalId: 'portal-1',
      projections: [reordered]
    });
    expect(second).toBe(first);
  });

  it('keeps identical batches idempotent regardless of product order', async () => {
    const secondProjection = projection({
      publishedProductId: 'published-2',
      localProductRef: 'product-2'
    });
    const first = await ecommerceCatalogSyncServiceInternals.buildBatchIdempotencyKey({
      portalId: 'portal-1',
      projections: [projection(), secondProjection]
    });
    const second = await ecommerceCatalogSyncServiceInternals.buildBatchIdempotencyKey({
      portalId: 'portal-1',
      projections: [secondProjection, projection()]
    });
    expect(second).toBe(first);
  });
});
