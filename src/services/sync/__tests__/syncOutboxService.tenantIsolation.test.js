import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let database;
let syncOutboxService;
let activeLicenseKey;
let assertLocalTenantSyncAccess;

const row = ({ id, licenseKey, status = 'pending', updatedAt = '2026-01-01T00:00:00.000Z' }) => ({
  id,
  licenseKey,
  entityType: 'product',
  operation: 'upsert',
  entityId: id,
  payload: { id },
  status,
  idempotencyKey: id,
  attempts: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt,
  nextRetryAt: null
});

beforeEach(async () => {
  vi.resetModules();
  activeLicenseKey = 'TENANT-B';
  assertLocalTenantSyncAccess = vi.fn(async (source) => {
    if (source?.license_key !== activeLicenseKey) {
      throw Object.assign(new Error('blocked'), { code: 'LOCAL_TENANT_SYNC_BLOCKED' });
    }
    return { status: 'pass' };
  });

  database = new Dexie(`lanzo-outbox-isolation-${crypto.randomUUID()}`);
  database.version(1).stores({
    sync_outbox: 'id,[status+createdAt],status,licenseKey,entityType'
  });
  await database.open();

  vi.doMock('../../db/dexie', () => ({ db: database }));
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

describe('syncOutboxService tenant isolation', () => {
  it('asserts the local tenant before an explicit category recovery read', async () => {
    await expect(syncOutboxService.assertTenantAccess({ licenseKey: 'TENANT-B' })).resolves.toBe(true);
    expect(assertLocalTenantSyncAccess).toHaveBeenCalledWith(
      { license_key: 'TENANT-B' },
      { reason: 'outbox_tenant_assertion' }
    );

    activeLicenseKey = 'TENANT-A';
    await expect(syncOutboxService.assertTenantAccess({ licenseKey: 'TENANT-B' }))
      .rejects.toMatchObject({ code: 'LOCAL_TENANT_SYNC_BLOCKED' });
  });

  it('pauses only the affected protocol family without consuming retries and resumes after compatibility', async () => {
    const customer = {
      ...row({ id: 'customer-op', licenseKey: 'TENANT-B' }),
      entityType: 'customer',
      attempts: 3,
      idempotencyKey: 'customer-idem',
      payload: { customer: { id: 'customer-1', debt: '42.50' } }
    };
    const unrelated = row({ id: 'product-op', licenseKey: 'TENANT-B' });
    await database.table('sync_outbox').bulkPut([customer, unrelated]);

    await syncOutboxService.pauseForUpdateRequiredFamily('customer_directory', { licenseKey: 'TENANT-B' });

    const paused = await database.table('sync_outbox').get('customer-op');
    expect(paused).toMatchObject({
      status: 'update_required',
      protocolFamily: 'customer_directory',
      attempts: 3,
      idempotencyKey: 'customer-idem',
      payload: customer.payload,
      lastError: 'CLOUD_CLIENT_UPDATE_REQUIRED'
    });
    expect(await syncOutboxService.getUpdateRequiredSummary({ licenseKey: 'TENANT-B' }))
      .toEqual([{ family: 'customer_directory', count: 1 }]);
    expect((await syncOutboxService.getPendingOperations({ licenseKey: 'TENANT-B' })).map(({ id }) => id))
      .toEqual(['product-op']);

    await syncOutboxService.resumeUpdateRequired('customer_directory', { licenseKey: 'TENANT-B' });
    expect(await database.table('sync_outbox').get('customer-op')).toMatchObject({
      status: 'pending',
      attempts: 3,
      idempotencyKey: 'customer-idem',
      payload: customer.payload,
      protocolFamily: null
    });
  });

  it('returns only explicitly scoped operations for the active tenant', async () => {
    await database.table('sync_outbox').bulkPut([
      row({ id: 'operation-a', licenseKey: 'TENANT-A' }),
      row({ id: 'operation-b', licenseKey: 'TENANT-B' }),
      row({ id: 'operation-legacy', licenseKey: null })
    ]);

    const pending = await syncOutboxService.getPendingOperations({ licenseKey: 'TENANT-B' });

    expect(pending.map((operation) => operation.id)).toEqual(['operation-b']);
    expect(await database.table('sync_outbox').count()).toBe(3);
    expect(await database.table('sync_outbox').get('operation-legacy')).toMatchObject({
      status: 'pending',
      licenseKey: null
    });
  });

  it('lists only Cloud-confirmed local projections still awaiting reconciliation for the active tenant', async () => {
    await database.table('sync_outbox').bulkPut([
      {
        ...row({ id: 'confirmed-category', licenseKey: 'TENANT-B', status: 'synced' }),
        entityType: 'category', remoteConfirmed: true, localReconciliationPending: true,
        result: { success: true, idempotency_key: 'confirmed-category' }
      },
      {
        ...row({ id: 'confirmed-resolved', licenseKey: 'TENANT-B', status: 'synced' }),
        entityType: 'product', remoteConfirmed: true, localReconciliationPending: false,
        result: { success: true, idempotency_key: 'confirmed-resolved' }
      },
      {
        ...row({ id: 'unconfirmed', licenseKey: 'TENANT-B', status: 'synced' }),
        entityType: 'product', remoteConfirmed: false, localReconciliationPending: true
      },
      {
        ...row({ id: 'foreign-confirmed', licenseKey: 'TENANT-A', status: 'synced' }),
        entityType: 'product', remoteConfirmed: true, localReconciliationPending: true
      }
    ]);

    await expect(syncOutboxService.listConfirmedLocalReconciliationOperations({ licenseKey: 'TENANT-B' }))
      .resolves.toMatchObject([{ id: 'confirmed-category', status: 'synced', remoteConfirmed: true }]);
    expect(assertLocalTenantSyncAccess).toHaveBeenCalledWith(
      { license_key: 'TENANT-B' },
      { reason: 'outbox_confirmed_projection_read' }
    );
  });

  it('refuses category recovery when a same-ID outbox operation has another tenant owner', async () => {
    await database.table('sync_outbox').bulkPut([
      { ...row({ id: 'foreign-category-op', licenseKey: 'TENANT-A' }), entityType: 'category', entityId: 'category-1' },
      { ...row({ id: 'active-category-op', licenseKey: 'TENANT-B' }), entityType: 'category', entityId: 'category-1' }
    ]);

    await expect(syncOutboxService.listOperationsForEntity({
      licenseKey: 'TENANT-B', entityType: 'category', entityId: 'category-1'
    })).rejects.toMatchObject({ code: 'LOCAL_TENANT_SYNC_BLOCKED' });
  });

  it('resets stuck processing rows only for the active tenant', async () => {
    await database.table('sync_outbox').bulkPut([
      row({ id: 'processing-a', licenseKey: 'TENANT-A', status: 'processing' }),
      row({ id: 'processing-b', licenseKey: 'TENANT-B', status: 'processing' }),
      row({ id: 'processing-legacy', licenseKey: null, status: 'processing' })
    ]);

    await expect(syncOutboxService.resetStuckProcessing(0, {
      licenseKey: 'TENANT-B'
    })).resolves.toBe(1);

    expect(await database.table('sync_outbox').get('processing-a')).toMatchObject({
      status: 'processing'
    });
    expect(await database.table('sync_outbox').get('processing-b')).toMatchObject({
      status: 'pending'
    });
    expect(await database.table('sync_outbox').get('processing-legacy')).toMatchObject({
      status: 'processing'
    });
  });

  it('does not mutate another tenant or an unscoped legacy operation', async () => {
    await database.table('sync_outbox').bulkPut([
      row({ id: 'operation-a', licenseKey: 'TENANT-A' }),
      row({ id: 'operation-legacy', licenseKey: null })
    ]);

    await expect(syncOutboxService.markProcessing('operation-a', {
      licenseKey: 'TENANT-B'
    })).rejects.toMatchObject({ code: 'LOCAL_TENANT_SYNC_BLOCKED' });
    await expect(syncOutboxService.markProcessing('operation-legacy', {
      licenseKey: 'TENANT-B'
    })).rejects.toMatchObject({ code: 'LOCAL_TENANT_SYNC_BLOCKED' });

    expect(await database.table('sync_outbox').toArray()).toEqual([
      expect.objectContaining({ id: 'operation-a', status: 'pending' }),
      expect.objectContaining({ id: 'operation-legacy', status: 'pending' })
    ]);
  });

  it('fails before reading the queue when runtime tenant validation rejects', async () => {
    activeLicenseKey = 'TENANT-A';
    await database.table('sync_outbox').put(row({
      id: 'operation-b',
      licenseKey: 'TENANT-B'
    }));

    await expect(
      syncOutboxService.getPendingOperations({ licenseKey: 'TENANT-B' })
    ).rejects.toMatchObject({ code: 'LOCAL_TENANT_SYNC_BLOCKED' });
    expect(await database.table('sync_outbox').get('operation-b')).toMatchObject({
      status: 'pending'
    });
  });

  it('never overwrites an unscoped legacy row with a colliding idempotency key', async () => {
    const legacy = row({ id: 'shared-id', licenseKey: null });
    await database.table('sync_outbox').put(legacy);

    await expect(syncOutboxService.enqueueOperation({
      licenseKey: 'TENANT-B',
      entityType: 'product',
      operation: 'upsert',
      entityId: 'product-b',
      idempotencyKey: 'shared-id',
      payload: { id: 'product-b' }
    })).rejects.toMatchObject({ code: 'LOCAL_TENANT_SYNC_BLOCKED' });

    expect(await database.table('sync_outbox').get('shared-id')).toEqual(legacy);
  });
});
