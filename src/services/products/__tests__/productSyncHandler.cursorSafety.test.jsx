// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  cloud: {
    upsertProduct: vi.fn(),
    upsertActiveIngredient: vi.fn(),
    pullCatalogChanges: vi.fn()
  },
  orchestrator: { registerEntitySyncHandler: vi.fn() }
}));

vi.mock('../productCloudRepository', () => ({ productCloudRepository: mocks.cloud }));
vi.mock('../../sync/posSyncOrchestrator', () => ({ posSyncOrchestrator: mocks.orchestrator }));
vi.mock('../../auth/actorRuntimeController', async (importOriginal) => {
  const actual = await importOriginal();
  const { getActiveTenantRuntime } = await import('../../db/tenantRuntimeRouter');
  return {
    ...actual,
    actorRuntimeController: actual.createActorRuntimeController({ getTenantAuthority: () => getActiveTenantRuntime() })
  };
});

import { actorRuntimeController } from '../../auth/actorRuntimeController';
import { db, STORES } from '../../db/dexie';
import { closeTestTenantRuntime, openTestTenantRuntime } from '../../../test/tenantRuntimeTestHarness';
import { useAppStore } from '../../../store/useAppStore';
import { syncOutboxService } from '../../sync/syncOutboxService';
import { syncMetaService } from '../../sync/syncMetaService';
import { buildSnapshotContextId, durableSnapshotService } from '../../sync/durableSnapshotService';
import { OUTBOX_STATUS, POS_SYNC_STORES, SYNC_ENTITY_TYPES, SYNC_OPERATIONS } from '../../sync/syncConstants';
import { PRODUCT_CATALOG_LAST_SEQ_KEY } from '../productConstants';
import { productLocalRepository } from '../productLocalRepository';
import { getCatalogPullSequence, productSyncHandler, pullCatalogChanges } from '../productSyncHandler';
import { batchToCloudPayload, productToCloudPayload } from '../productMapper';

const TEST_LICENSE_KEY = 'license-key-sha256:test-tenant-runtime-a';
const OTHER_LICENSE_KEY = 'license-key-sha256:other-business';

const cloudProduct = (id, name, serverVersion = 1) => ({
  ...productToCloudPayload({
    id, name, categoryId: null, price: 10, cost: 4, stock: 0, committedStock: 0,
    trackStock: true, isActive: true
  }),
  license_id: TEST_LICENSE_KEY,
  laboratory_id: null,
  // The Cloud product serializer preserves the nullable SQL value when a
  // legacy product has no pharmacy classification.
  requires_prescription: null,
  server_version: serverVersion,
  deleted_at: null,
  created_at: '2026-11-01T10:00:00.000Z',
  updated_at: '2026-11-01T10:00:00.000Z'
});

const cloudBatch = (id, productId, serverVersion = 1) => ({
  ...batchToCloudPayload({
    id, productId, stock: 0, committedStock: 0, cost: 4, price: 10,
    trackStock: true, isActive: true, status: 'active'
  }),
  license_id: TEST_LICENSE_KEY,
  server_version: serverVersion,
  deleted_at: null,
  created_at: '2026-11-01T10:00:00.000Z',
  updated_at: '2026-11-01T10:00:00.000Z'
});

const pendingProduct = (id, name = 'Pendiente local') => ({
  id,
  name,
  categoryId: '',
  price: 10,
  cost: 4,
  stock: 0,
  isActive: true,
  serverVersion: null,
  syncStatus: 'pending',
  pendingOperationId: id,
  localMutationId: id,
  lastSyncedAt: null
});

const productOperation = (id, name = 'Producto propio') => ({
  id,
  idempotencyKey: id,
  licenseKey: TEST_LICENSE_KEY,
  entityType: SYNC_ENTITY_TYPES.PRODUCT,
  entityId: id,
  operation: SYNC_OPERATIONS.UPSERT,
  payload: { product: { ...cloudProduct(id, name), name }, expectedVersion: null }
});

const seedPendingProductOperation = (operation) => db.table(POS_SYNC_STORES.OUTBOX).put({
  ...operation,
  status: OUTBOX_STATUS.PENDING,
  attempts: 0
});

const grantProductActor = (sessionId = 'product-cursor-session') => {
  actorRuntimeController.lock('product_cursor_test_reset');
  actorRuntimeController.beginAuthentication({ actorType: 'admin', deviceRef: 'product-cursor-device' });
  actorRuntimeController.grant({
    actorType: 'admin',
    actorId: 'product-cursor-admin',
    sessionId,
    deviceRef: 'product-cursor-device',
    permissions: ['products'],
    authorizationExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString()
  });
  useAppStore.setState({ appStatus: 'ready' });
};

describe('product sync read cursor safety', () => {
  beforeEach(async () => {
    await openTestTenantRuntime();
    useAppStore.setState({ appStatus: 'ready', licenseDetails: {
      license_key: TEST_LICENSE_KEY,
      plan_code: 'pro',
      valid: true,
      features: { cloud_pos_sync: true, cloud_products_sync: true }
    } });
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    actorRuntimeController.lock('product_cursor_test_reset');
    for (const method of Object.values(mocks.cloud)) method.mockReset();
    vi.spyOn(syncOutboxService, 'listConfirmedLocalReconciliationOperations').mockResolvedValue([]);
    mocks.cloud.pullCatalogChanges.mockResolvedValue({
      success: true, categories: [], products: [], batches: [], latest_change_seq: 0, has_more: false
    });
    grantProductActor();
    mocks.cloud.upsertProduct.mockImplementation(async ({ product, idempotencyKey }) => ({
      success: true,
      idempotency_key: idempotencyKey,
      product: cloudProduct(product.id, product.name),
      latest_change_seq: 42
    }));
  });

  afterEach(async () => {
    actorRuntimeController.lock('product_cursor_test_closed');
    useAppStore.setState({ licenseDetails: null });
    await closeTestTenantRuntime();
    vi.restoreAllMocks();
  });

  it.each([
    ['terminal al día antes de la reserva', 40, true],
    ['terminal que se conecta después', 0, true],
    ['terminal con compromiso histórico sin procedencia', 40, false]
  ])('retoma los eventos de reserva y liberación desde su cursor: %s', async (_terminal, cursor, known) => {
    const product = { ...cloudProduct('reserved-product', 'Producto reservado', 2), stock: 17, committed_stock: 1 };
    const batch = { ...cloudBatch('reserved-batch', product.id, 2), stock: 17, committed_stock: 1 };
    if (cursor > 0) {
      const legacyCommitment = known ? 0 : 1;
      await db.table(STORES.MENU).put({
        id: product.id, name: product.name, stock: 17, committedStock: legacyCommitment, serverVersion: 1,
        syncStatus: 'synced', lastSyncedAt: product.updated_at
      });
      await db.table(STORES.PRODUCT_BATCHES).put({
        id: batch.id, productId: product.id, stock: 17, committedStock: legacyCommitment, serverVersion: 1,
        syncStatus: 'synced', lastSyncedAt: product.updated_at
      });
      await syncMetaService.setMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, cursor, { licenseKey: TEST_LICENSE_KEY });
    }
    mocks.cloud.pullCatalogChanges.mockImplementation(async ({ sinceChangeSeq }) => {
      if (sinceChangeSeq === cursor) {
        return { success: true, products: [product], batches: [batch], latest_change_seq: 42, has_more: false };
      }
      expect(sinceChangeSeq).toBe(42);
      return {
        success: true,
        products: [{ ...product, committed_stock: 0, server_version: 3 }],
        batches: [{ ...batch, committed_stock: 0, server_version: 3 }],
        latest_change_seq: 44, has_more: false
      };
    });

    await expect(pullCatalogChanges(TEST_LICENSE_KEY)).resolves.toMatchObject({ applied: 2, latestChangeSeq: 42 });
    expect(await db.table(STORES.MENU).get(product.id)).toMatchObject({ stock: 17, committedStock: 1, serverVersion: 2 });
    expect(await db.table(STORES.PRODUCT_BATCHES).get(batch.id)).toMatchObject({ stock: 17, committedStock: 1, serverVersion: 2 });

    mocks.cloud.pullCatalogChanges.mockRejectedValueOnce(new Error('Conexión interrumpida'));
    await expect(pullCatalogChanges(TEST_LICENSE_KEY)).rejects.toThrow('Conexión interrumpida');
    expect(await syncMetaService.getMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 0, { licenseKey: TEST_LICENSE_KEY })).toBe(42);
    await expect(pullCatalogChanges(TEST_LICENSE_KEY)).resolves.toMatchObject({ applied: 2, latestChangeSeq: 44 });
    const postRelease = { stock: 17, committedStock: known ? 0 : 1, serverVersion: 3 };
    expect(await db.table(STORES.MENU).get(product.id)).toMatchObject(postRelease);
    expect(await db.table(STORES.PRODUCT_BATCHES).get(batch.id)).toMatchObject(postRelease);
  });

  it('keeps a remote change before a write ACK reachable from the old cursor', async () => {
    await db.table(STORES.MENU).put(pendingProduct('own-product-42', 'Escritura propia'));
    await syncMetaService.setMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 40, { licenseKey: TEST_LICENSE_KEY });
    const ownAck = cloudProduct('own-product-42', 'Escritura propia', 2);
    mocks.cloud.upsertProduct.mockResolvedValueOnce({
      success: true, idempotency_key: 'own-product-42', product: ownAck, latest_change_seq: 42
    });

    const operation = productOperation('own-product-42', 'Escritura propia');
    await seedPendingProductOperation(operation);
    await expect(productSyncHandler.pushOperation(operation))
      .resolves.toMatchObject({ success: true, product: { id: 'own-product-42' } });
    expect(await syncMetaService.getMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 0, { licenseKey: TEST_LICENSE_KEY })).toBe(40);
    expect(await productLocalRepository.getCatalogRecordForSync(SYNC_ENTITY_TYPES.PRODUCT, 'own-product-42'))
      .toMatchObject({ name: 'Escritura propia', syncStatus: 'synced', serverVersion: 2 });

    const remote41 = cloudProduct('remote-product-41', 'Cambio remoto anterior', 1);
    mocks.cloud.pullCatalogChanges.mockResolvedValue({
      success: true,
      categories: [],
      products: [remote41, ownAck],
      batches: [],
      latest_change_seq: 42,
      has_more: false
    });
    await expect(pullCatalogChanges(TEST_LICENSE_KEY)).resolves.toMatchObject({ applied: 2, latestChangeSeq: 42 });

    expect(mocks.cloud.pullCatalogChanges.mock.calls[0][0].sinceChangeSeq).toBe(40);
    expect(await productLocalRepository.getCatalogRecordForSync(SYNC_ENTITY_TYPES.PRODUCT, remote41.id))
      .toMatchObject({ name: 'Cambio remoto anterior', serverVersion: 1 });
    expect(await db.table(STORES.MENU).count()).toBe(2);
    expect(await syncMetaService.getMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 0, { licenseKey: TEST_LICENSE_KEY })).toBe(42);
  });

  it('does not let out-of-order write ACKs move the cursor and applies each record once on pull', async () => {
    await db.table(STORES.MENU).bulkPut([
      pendingProduct('own-product-42', 'Primera operación'),
      pendingProduct('own-product-43', 'Segunda operación')
    ]);
    await syncMetaService.setMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 40, { licenseKey: TEST_LICENSE_KEY });

    let resolveFirst;
    let resolveSecond;
    mocks.cloud.upsertProduct
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }));
    const firstOperation = productOperation('own-product-42', 'Primera operación');
    const secondOperation = productOperation('own-product-43', 'Segunda operación');
    await Promise.all([
      seedPendingProductOperation(firstOperation),
      seedPendingProductOperation(secondOperation)
    ]);
    const firstPush = productSyncHandler.pushOperation(firstOperation);
    const secondPush = productSyncHandler.pushOperation(secondOperation);
    await vi.waitFor(() => expect(mocks.cloud.upsertProduct).toHaveBeenCalledTimes(2));

    resolveSecond({ success: true, idempotency_key: 'own-product-43',
      product: cloudProduct('own-product-43', 'Segunda operación', 1), change_seq: 43 });
    await secondPush;
    resolveFirst({ success: true, idempotency_key: 'own-product-42',
      product: cloudProduct('own-product-42', 'Primera operación', 1), change_seq: 42 });
    await firstPush;
    expect(await syncMetaService.getMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 0, { licenseKey: TEST_LICENSE_KEY })).toBe(40);

    mocks.cloud.pullCatalogChanges.mockResolvedValueOnce({
      success: true,
      categories: [],
      products: [
        cloudProduct('remote-product-41', 'Cambio remoto'),
        cloudProduct('own-product-42', 'Primera operación'),
        cloudProduct('own-product-43', 'Segunda operación')
      ],
      batches: [],
      latest_change_seq: 43,
      has_more: false
    });
    await expect(pullCatalogChanges(TEST_LICENSE_KEY)).resolves.toMatchObject({ applied: 3, latestChangeSeq: 43 });
    expect(await db.table(STORES.MENU).count()).toBe(3);
    expect(await syncMetaService.getMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 0, { licenseKey: TEST_LICENSE_KEY })).toBe(43);
  });

  it('registers and ACKs active ingredient operations before remapping dependent product outbox data', async () => {
    expect(mocks.orchestrator.registerEntitySyncHandler).toHaveBeenCalledWith(
      SYNC_ENTITY_TYPES.ACTIVE_INGREDIENT, productSyncHandler
    );
    const activeIngredient = {
      id: 'ai-client-id', businessKey: TEST_LICENSE_KEY, name: 'Paracetamol', nameKey: 'paracetamol',
      isActive: true, syncStatus: 'pending', serverVersion: null,
      pendingOperationId: 'ai-operation', localMutationId: 'ai-operation'
    };
    await db.table(STORES.ACTIVE_INGREDIENTS).put(activeIngredient);
    const product = pendingProduct('product-with-composition');
    product.metadata = { pharmacy: {
      dosageFormCode: 'tablet', dosageForm: 'Tableta',
      commercialPresentation: { version: 1, packageType: 'box', contentAmount: 10, contentUnit: 'tableta' },
      composition: { version: 1, activeIngredients: [{
        activeIngredientId: activeIngredient.id, name: activeIngredient.name, amount: 500,
        unit: 'mg', basisAmount: 1, basisUnit: 'tableta'
      }] }
    } };
    await db.table(STORES.MENU).put(product);
    const productOutbox = {
      id: 'product-operation', entityType: SYNC_ENTITY_TYPES.PRODUCT, status: 'pending',
      payload: { product }
    };
    await db.table('sync_outbox').put(productOutbox);
    const operation = {
      id: 'ai-operation', idempotencyKey: 'ai-operation', licenseKey: TEST_LICENSE_KEY,
      entityType: SYNC_ENTITY_TYPES.ACTIVE_INGREDIENT, entityId: activeIngredient.id,
      operation: SYNC_OPERATIONS.UPSERT,
      payload: { activeIngredient, expectedVersion: null }
    };
    mocks.cloud.upsertActiveIngredient.mockResolvedValueOnce({
      success: true, idempotency_key: operation.idempotencyKey,
      active_ingredient: {
        id: 'ai-canonical-id', client_id: activeIngredient.id, name: 'Paracetamol',
        name_key: 'paracetamol', is_active: true, server_version: 1
      }
    });

    await expect(productSyncHandler.pushOperation(operation)).resolves.toMatchObject({ success: true });

    expect(mocks.cloud.upsertActiveIngredient).toHaveBeenCalledWith(expect.objectContaining({
      activeIngredient: operation.payload.activeIngredient, idempotencyKey: operation.idempotencyKey
    }));
    expect(await db.table(STORES.ACTIVE_INGREDIENTS).get('ai-canonical-id')).toMatchObject({
      nameKey: 'paracetamol', syncStatus: 'synced', serverVersion: 1
    });
    expect((await db.table(STORES.MENU).get(product.id)).metadata.pharmacy.composition.activeIngredients[0])
      .toMatchObject({ activeIngredientId: 'ai-canonical-id', name: 'Paracetamol' });
    expect((await db.table(STORES.MENU).get(product.id)).metadata.pharmacy).toMatchObject({
      dosageFormCode: 'tablet',
      commercialPresentation: { version: 1, packageType: 'box', contentAmount: 10, contentUnit: 'tableta' }
    });
    expect((await db.table('sync_outbox').get(productOutbox.id)).payload.product.metadata.pharmacy.composition.activeIngredients[0])
      .toMatchObject({ activeIngredientId: 'ai-canonical-id' });
    expect((await db.table('sync_outbox').get(productOutbox.id)).payload.product.metadata.pharmacy.commercialPresentation)
      .toEqual({ version: 1, packageType: 'box', contentAmount: 10, contentUnit: 'tableta' });
  });

  it('keeps product pushes pending until each structured ingredient dependency is cloud-confirmed', async () => {
    const activeIngredient = {
      id: 'ai-pending', businessKey: TEST_LICENSE_KEY, name: 'Paracetamol', nameKey: 'paracetamol',
      isActive: true, syncStatus: 'pending', serverVersion: null
    };
    await db.table(STORES.ACTIVE_INGREDIENTS).put(activeIngredient);
    const operation = productOperation('product-awaits-active-ingredient');
    operation.payload.product.metadata = { pharmacy: { composition: { version: 1, activeIngredients: [{
      activeIngredientId: activeIngredient.id, name: activeIngredient.name, amount: 500,
      unit: 'mg', basisAmount: 1, basisUnit: 'tableta'
    }] } } };
    await db.table(STORES.MENU).put({ ...pendingProduct(operation.entityId), metadata: operation.payload.product.metadata });

    await expect(productSyncHandler.pushOperation(operation)).rejects.toMatchObject({
      code: 'PRODUCT_ACTIVE_INGREDIENT_DEPENDENCY_PENDING', retryable: true
    });
    expect(mocks.cloud.upsertProduct).not.toHaveBeenCalled();
  });

  it('keeps the pull cursor monotonic when older pull responses finish last', async () => {
    await syncMetaService.setMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 40, { licenseKey: TEST_LICENSE_KEY });
    const initialPullSequence = getCatalogPullSequence();
    let resolveOlderPage;
    let resolveNewerPage;
    mocks.cloud.pullCatalogChanges
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOlderPage = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveNewerPage = resolve; }));

    const olderPull = pullCatalogChanges(TEST_LICENSE_KEY);
    const newerPull = pullCatalogChanges(TEST_LICENSE_KEY);
    await vi.waitFor(() => expect(mocks.cloud.pullCatalogChanges).toHaveBeenCalledTimes(2));
    expect(getCatalogPullSequence()).toBe(initialPullSequence + 2);
    resolveNewerPage({
      success: true, categories: [], products: [cloudProduct('pull-seq-42', 'Página 42')],
      batches: [], latest_change_seq: 42, has_more: false
    });
    const newerResult = await newerPull;
    resolveOlderPage({
      success: true, categories: [], products: [cloudProduct('pull-seq-41', 'Página 41')],
      batches: [], latest_change_seq: 41, has_more: false
    });
    const olderResult = await olderPull;

    expect(newerResult.syncSequence).toBe(initialPullSequence + 2);
    expect(olderResult.syncSequence).toBe(initialPullSequence + 1);
    expect(mocks.cloud.pullCatalogChanges.mock.calls.map(([request]) => request.sinceChangeSeq)).toEqual([40, 40]);
    expect(await db.table(STORES.MENU).count()).toBe(2);
    expect(await syncMetaService.getMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 0, { licenseKey: TEST_LICENSE_KEY })).toBe(42);
  });

  it('replays every delta page from the snapshot reference while retaining a higher legacy cursor', async () => {
    grantProductActor('product-reconcile-session');
    await syncMetaService.setMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 100, { licenseKey: TEST_LICENSE_KEY });
    const actorHandle = actorRuntimeController.capture('products');
    const contextId = buildSnapshotContextId({
      licenseKey: TEST_LICENSE_KEY,
      streamKey: 'product_catalog',
      scope: { entities: ['category', 'active_ingredient', 'product', 'product_batch'], includeDeleted: true },
      actorHandle
    });
    await durableSnapshotService.runConsistentSnapshot({
      licenseKey: TEST_LICENSE_KEY,
      streamKey: 'product_catalog',
      contextId,
      actorHandle,
      cursorKey: PRODUCT_CATALOG_LAST_SEQ_KEY,
      fetchPage: async () => ({
        success: true,
        snapshot_contract: 'keyset_reference_v1',
        snapshot_contract_version: 1,
        snapshot_reference_change_seq: 50,
        has_more: false,
        snapshot_complete: true,
        next_page_cursor: null
      }),
      applyPage: async () => ({ applied: 0, rowCount: 0 })
    });

    mocks.cloud.pullCatalogChanges
      .mockResolvedValueOnce({ success: true, products: [cloudProduct('replay-60', 'Secuencia 60')],
        categories: [], batches: [], latest_change_seq: 60, has_more: true })
      .mockResolvedValueOnce({ success: true, products: [cloudProduct('replay-70', 'Secuencia 70')],
        categories: [], batches: [], latest_change_seq: 70, has_more: true })
      .mockResolvedValueOnce({ success: true, products: [cloudProduct('replay-80', 'Secuencia 80')],
        categories: [], batches: [], latest_change_seq: 80, has_more: false });

    await expect(productSyncHandler.onEvents([], { licenseKey: TEST_LICENSE_KEY, force: true }))
      .resolves.toMatchObject({ latestChangeSeq: 80, syncDeferred: false });

    expect(mocks.cloud.pullCatalogChanges.mock.calls.map(([request]) => request.sinceChangeSeq))
      .toEqual([50, 60, 70]);
    expect(await syncMetaService.getMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 0, { licenseKey: TEST_LICENSE_KEY })).toBe(100);
    expect(await db.table(STORES.MENU).bulkGet(['replay-60', 'replay-70', 'replay-80']))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'replay-60' }),
        expect.objectContaining({ id: 'replay-70' }),
        expect.objectContaining({ id: 'replay-80' })
      ]));
    expect((await durableSnapshotService.getState({
      licenseKey: TEST_LICENSE_KEY, streamKey: 'product_catalog', contextId
    })).status).toBe('complete');
  });

  it('does not report snapshot completion when durable cursor persistence does not return a stored cursor', async () => {
    grantProductActor('product-snapshot-persist-session');
    await syncMetaService.setMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 100, { licenseKey: TEST_LICENSE_KEY });
    const actorHandle = actorRuntimeController.capture('products');
    const contextId = buildSnapshotContextId({
      licenseKey: TEST_LICENSE_KEY,
      streamKey: 'product_catalog',
      scope: { entities: ['category', 'active_ingredient', 'product', 'product_batch'], includeDeleted: true },
      actorHandle
    });
    const failCursorWrite = vi.spyOn(syncMetaService, 'advanceMeta').mockResolvedValueOnce(false);
    const fetchPage = async () => ({
      success: true,
      snapshot_contract: 'keyset_reference_v1',
      snapshot_contract_version: 1,
      snapshot_reference_change_seq: 0,
      has_more: false,
      snapshot_complete: true,
      next_page_cursor: null
    });
    const applyPage = async () => ({ applied: 0, rowCount: 0 });

    await expect(durableSnapshotService.runConsistentSnapshot({
      licenseKey: TEST_LICENSE_KEY, streamKey: 'product_catalog', contextId, actorHandle,
      cursorKey: PRODUCT_CATALOG_LAST_SEQ_KEY, fetchPage, applyPage
    })).rejects.toThrow('POS_SYNC_SNAPSHOT_CURSOR_PERSIST_FAILED');
    expect((await durableSnapshotService.getState({
      licenseKey: TEST_LICENSE_KEY, streamKey: 'product_catalog', contextId
    })).status).toBe('snapshot_complete');

    failCursorWrite.mockRestore();
    await expect(durableSnapshotService.runConsistentSnapshot({
      licenseKey: TEST_LICENSE_KEY, streamKey: 'product_catalog', contextId, actorHandle,
      cursorKey: PRODUCT_CATALOG_LAST_SEQ_KEY, fetchPage, applyPage
    })).resolves.toMatchObject({ snapshotComplete: true, recoveryPending: true, referenceChangeSeq: 0 });
    expect(await syncMetaService.getMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, null, { licenseKey: TEST_LICENSE_KEY })).toBe(100);
  });

  it('leaves the cursor unchanged when a downloaded page cannot be applied', async () => {
    await syncMetaService.setMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 40, { licenseKey: TEST_LICENSE_KEY });
    mocks.cloud.pullCatalogChanges.mockResolvedValue({
      success: true, categories: [], products: [cloudProduct('remote-product-41', 'Cambio remoto')],
      batches: [], latest_change_seq: 41, has_more: false
    });
    const failure = new Error('LOCAL_APPLY_FAILED');
    const apply = vi.spyOn(productLocalRepository, 'applyCloudCatalog').mockRejectedValueOnce(failure);

    await expect(pullCatalogChanges(TEST_LICENSE_KEY)).rejects.toBe(failure);
    expect(await syncMetaService.getMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 0, { licenseKey: TEST_LICENSE_KEY })).toBe(40);

    apply.mockRestore();
    await expect(pullCatalogChanges(TEST_LICENSE_KEY)).resolves.toMatchObject({ applied: 1, latestChangeSeq: 41 });
    expect(await syncMetaService.getMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 0, { licenseKey: TEST_LICENSE_KEY })).toBe(41);
  });

  it('preserves a pending local catalog edit while applying a pull page', async () => {
    await db.table(STORES.MENU).put(pendingProduct('local-pending-product', 'Edición local pendiente'));
    await syncMetaService.setMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 40, { licenseKey: TEST_LICENSE_KEY });
    mocks.cloud.pullCatalogChanges.mockResolvedValue({
      success: true,
      categories: [],
      products: [cloudProduct('local-pending-product', 'Versión remota', 2)],
      batches: [],
      latest_change_seq: 41,
      has_more: false
    });

    await expect(pullCatalogChanges(TEST_LICENSE_KEY)).rejects.toMatchObject({ code: 'PRODUCT_CATALOG_LOCAL_CHANGES_PENDING' });

    expect(await productLocalRepository.getCatalogRecordForSync(SYNC_ENTITY_TYPES.PRODUCT, 'local-pending-product'))
      .toMatchObject({ name: 'Edición local pendiente', syncStatus: 'pending', localMutationId: 'local-pending-product' });
    expect(await syncMetaService.getMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 0, { licenseKey: TEST_LICENSE_KEY })).toBe(40);

    await db.table(STORES.MENU).update('local-pending-product', {
      syncStatus: 'synced', serverVersion: 1, pendingOperationId: null,
      localMutationId: null, lastSyncedAt: '2026-11-01T10:00:00.000Z'
    });
    await expect(pullCatalogChanges(TEST_LICENSE_KEY)).resolves.toMatchObject({ applied: 1, latestChangeSeq: 41 });
    expect(await productLocalRepository.getCatalogRecordForSync(SYNC_ENTITY_TYPES.PRODUCT, 'local-pending-product'))
      .toMatchObject({ name: 'Versión remota', serverVersion: 2, syncStatus: 'synced' });
    expect(await syncMetaService.getMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 0, { licenseKey: TEST_LICENSE_KEY })).toBe(41);
  });

  it('rejects a late ACK after its actor session changes and keeps both license cursors intact', async () => {
    grantProductActor();
    await syncMetaService.setMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 40, { licenseKey: TEST_LICENSE_KEY });
    await syncMetaService.setMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 90, { licenseKey: OTHER_LICENSE_KEY });
    let resolveCloud;
    mocks.cloud.upsertProduct.mockImplementationOnce(() => new Promise((resolve) => { resolveCloud = resolve; }));
    const actorHandle = actorRuntimeController.capture();
    const operation = productOperation('actor-fenced-product', 'Respuesta tardía');
    const push = productSyncHandler.pushOperation(operation, { actorHandle });
    await vi.waitFor(() => expect(resolveCloud).toBeTypeOf('function'));

    actorRuntimeController.lock('product_session_changed');
    resolveCloud({ success: true, product: cloudProduct(operation.entityId, 'Respuesta tardía', 1), change_seq: 41 });
    await expect(push).rejects.toMatchObject({ code: expect.stringMatching(/^ACTOR_/) });

    expect(await productLocalRepository.getCatalogRecordForSync(SYNC_ENTITY_TYPES.PRODUCT, operation.entityId)).toBeUndefined();
    expect(await syncMetaService.getMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 0, { licenseKey: TEST_LICENSE_KEY })).toBe(40);
    expect(await syncMetaService.getMeta(PRODUCT_CATALOG_LAST_SEQ_KEY, 0, { licenseKey: OTHER_LICENSE_KEY })).toBe(90);
  });
});
