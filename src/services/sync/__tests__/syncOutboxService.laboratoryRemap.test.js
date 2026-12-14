import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let database;
let syncOutboxService;
let activeLicenseKey;
let assertLocalTenantSyncAccess;

const remapConflict = (overrides = {}) => ({
  id: 'old-idempotency-key',
  idempotencyKey: 'old-idempotency-key',
  licenseKey: 'TENANT-A',
  entityType: 'product',
  operation: 'upsert',
  entityId: 'product-1',
  payload: { product: { id: 'product-1', laboratory_id: 'local-lab' }, expectedVersion: 3 },
  status: 'conflict',
  attempts: 1,
  claimedAt: '2026-12-01T12:00:00.000Z',
  conflictPayload: {
    code: 'PHARMACY_LABORATORY_OUTBOX_REMAP_RECONCILIATION_REQUIRED',
    previousLaboratoryId: 'local-lab', canonicalLaboratoryId: 'cloud-lab'
  },
  createdAt: '2026-12-01T12:00:00.000Z',
  updatedAt: '2026-12-01T12:00:00.000Z',
  ...overrides
});

beforeEach(async () => {
  vi.resetModules();
  activeLicenseKey = 'TENANT-A';
  assertLocalTenantSyncAccess = vi.fn(async (source) => {
    if (source?.license_key !== activeLicenseKey) {
      throw Object.assign(new Error('blocked'), { code: 'LOCAL_TENANT_SYNC_BLOCKED' });
    }
    return { status: 'pass' };
  });
  database = new Dexie(`lanzo-outbox-laboratory-remap-${crypto.randomUUID()}`);
  database.version(1).stores({
    sync_outbox: 'id,[status+createdAt],status,licenseKey,entityType',
    menu: 'id'
  });
  await database.open();

  vi.doMock('../../db/dexie', () => ({ db: database, STORES: { MENU: 'menu' } }));
  vi.doMock('../syncDexieBootstrap', () => ({}));
  vi.doMock('../../tenant/localTenantGuard', () => ({
    assertLocalTenantSyncAccess,
    runWithLocalTenantSyncLease: async (source, _options, operation) => {
      await assertLocalTenantSyncAccess(source);
      return operation();
    },
    isLocalTenantAccessError: (error) => String(error?.code || '').startsWith('LOCAL_TENANT_')
  }));

  ({ syncOutboxService } = await import('../syncOutboxService'));
});

afterEach(async () => {
  const name = database?.name;
  database?.close();
  if (name) await Dexie.delete(name);
  vi.doUnmock('../../db/dexie');
  vi.doUnmock('../syncDexieBootstrap');
  vi.doUnmock('../../tenant/localTenantGuard');
});

describe('syncOutboxService laboratory remap reconciliation', () => {
  it('does not allow a late acknowledgement to erase the remap conflict', async () => {
    await database.table('sync_outbox').put(remapConflict());

    await expect(syncOutboxService.markSynced('old-idempotency-key', { success: true }, {
      licenseKey: 'TENANT-A'
    })).resolves.toBe(false);
    await expect(database.table('sync_outbox').get('old-idempotency-key')).resolves.toMatchObject({
      status: 'conflict',
      conflictPayload: { code: 'PHARMACY_LABORATORY_OUTBOX_REMAP_RECONCILIATION_REQUIRED' }
    });
  });

  it('does not accept an ACK from an older claim or preserve a newer idempotency identity', async () => {
    await database.table('sync_outbox').put({
      id: 'mutation-2', idempotencyKey: 'mutation-key-2', licenseKey: 'TENANT-A',
      entityType: 'product', entityId: 'product-1', status: 'processing', claimToken: 'claim-2'
    });

    await expect(syncOutboxService.markSynced('mutation-2', {
      success: true, idempotency_key: 'mutation-key-1'
    }, { licenseKey: 'TENANT-A', claimToken: 'claim-1', idempotencyKey: 'mutation-key-1' })).resolves.toBe(false);
    await expect(database.table('sync_outbox').get('mutation-2')).resolves.toMatchObject({
      status: 'processing', idempotencyKey: 'mutation-key-2', claimToken: 'claim-2'
    });
  });

  it('stores a Cloud receipt as confirmed while keeping local projection reconciliation pending', async () => {
    await database.table('sync_outbox').put({
      id: 'mutation-3', idempotencyKey: 'mutation-key-3', licenseKey: 'TENANT-A',
      entityType: 'inventory_entry', entityId: 'medicine-1', status: 'processing', claimToken: 'claim-3'
    });

    await expect(syncOutboxService.markSynced('mutation-3', {
      success: true, idempotency_key: 'mutation-key-3', cloudConfirmed: true,
      localReconciliationPending: true, localProjectionStatus: 'reconciliation_pending'
    }, { licenseKey: 'TENANT-A', claimToken: 'claim-3', idempotencyKey: 'mutation-key-3' })).resolves.toBe(true);
    await expect(database.table('sync_outbox').get('mutation-3')).resolves.toMatchObject({
      status: 'synced', remoteConfirmed: true, localReconciliationPending: true,
      localProjectionStatus: 'reconciliation_pending',
      result: { idempotency_key: 'mutation-key-3' }
    });
  });

  it('atomically retains the old receipt and creates a fresh pending idempotency key', async () => {
    await database.table('sync_outbox').put(remapConflict());
    await database.table('menu').put({
      id: 'product-1', name: 'Producto', laboratoryId: 'local-lab', laboratory: 'Pisa',
      syncStatus: 'pending', serverVersion: 3, pendingOperationId: 'old-idempotency-key',
      localMutationId: 'old-idempotency-key', stock: 8
    });

    const operation = await syncOutboxService.requeueLaboratoryRemapProductOperation('old-idempotency-key', {
      licenseKey: 'TENANT-A', expectedIdempotencyKey: 'old-idempotency-key',
      idempotencyKey: 'fresh-idempotency-key',
      payload: { product: { id: 'product-1', laboratory_id: 'cloud-lab' }, expectedVersion: 4 },
      cloudProduct: { id: 'product-1', server_version: 4 },
      localLaboratoryId: 'cloud-lab', localLaboratoryName: 'Laboratorio Pisa',
      terminalStatus: 'synced', reconciliation: { reason: 'confirmed_cloud_state' }
    });

    expect(operation).toMatchObject({
      id: 'fresh-idempotency-key', idempotencyKey: 'fresh-idempotency-key',
      status: 'pending', attempts: 0,
      payload: { product: { laboratory_id: 'cloud-lab' }, expectedVersion: 4 }
    });
    await expect(database.table('sync_outbox').get('old-idempotency-key')).resolves.toMatchObject({
      status: 'synced', payload: { product: { laboratory_id: 'local-lab' } },
      conflictPayload: { resolved: true, replacedBy: 'fresh-idempotency-key' }
    });
    await expect(database.table('menu').get('product-1')).resolves.toMatchObject({
      laboratoryId: 'cloud-lab', laboratory: 'Laboratorio Pisa',
      syncStatus: 'pending', serverVersion: 4, pendingOperationId: 'fresh-idempotency-key',
      localMutationId: 'fresh-idempotency-key', stock: 8
    });
  });

  it('checks the active tenant before resolving a conflict', async () => {
    await database.table('sync_outbox').put(remapConflict());
    activeLicenseKey = 'TENANT-B';

    await expect(syncOutboxService.listLaboratoryRemapConflicts({ licenseKey: 'TENANT-A' }))
      .rejects.toMatchObject({ code: 'LOCAL_TENANT_SYNC_BLOCKED' });
    await expect(database.table('sync_outbox').get('old-idempotency-key'))
      .resolves.toMatchObject({ status: 'conflict' });
  });
});
