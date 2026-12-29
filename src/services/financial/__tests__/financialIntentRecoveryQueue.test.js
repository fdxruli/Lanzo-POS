import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ database: null, handle: null, recover: vi.fn() }));

vi.mock('../../db/dexie', () => ({
  STORES: { FINANCIAL_INTENTS: 'financial_intents' },
  db: {
    table: name => runtime.database.table(name),
    transaction: (...args) => runtime.database.transaction(...args)
  }
}));
vi.mock('../../auth/actorRuntimeController', () => ({
  ACTOR_RUNTIME_STATUS: { GRANTED: 'granted' },
  actorRuntimeController: { capture: () => runtime.handle, subscribe: () => () => {}, getState: () => ({ status: 'granted' }) }
}));
vi.mock('../../cash/cashActor', () => ({ getCashMode: () => ({ cloudEnabled: true, licenseKey: 'fixture-license' }) }));
vi.mock('../../cash/cashRepository', () => ({}));
vi.mock('../../salesCloud/salesCloudCashierService', () => ({}));
vi.mock('../financialCancellationProjection', () => ({}));
vi.mock('../financialIntentRecovery', () => ({ recoverFinancialIntent: (...args) => runtime.recover(...args) }));
vi.mock('../financialProjectionRegistry', () => ({ applyFinancialProjection: vi.fn() }));

import { listFinancialIntentsForRecovery } from '../financialIntentLedger';
import { recoverCurrentFinancialIntents } from '../financialIntentRecoveryCoordinator';

let databaseName;
const makeHandle = (actorId = 'queue-a') => {
  let checks = 0;
  let staleAt = Infinity;
  return {
    actorKey: `staff:${actorId}`,
    actorType: 'staff',
    actorId,
    deviceRef: 'device-a',
    tenant: { opaqueId: 'tenant-queue', databaseName: 'LanzoDB_t_queue' },
    assertCurrent: () => {
      checks += 1;
      if (checks >= staleAt) {
        const error = new Error('ACTOR_CONTEXT_STALE');
        error.code = 'ACTOR_CONTEXT_STALE';
        throw error;
      }
    },
    get checks() { return checks; },
    makeStaleAt(value) { staleAt = value; }
  };
};

beforeEach(async () => {
  databaseName = `financial-recovery-queue-${crypto.randomUUID()}`;
  runtime.database = new Dexie(databaseName);
  runtime.database.version(1).stores({ financial_intents: 'id,originActorKey,status' });
  await runtime.database.open();
  runtime.handle = makeHandle();
  runtime.recover.mockReset();
});

afterEach(async () => {
  runtime.database?.close();
  await Dexie.delete(databaseName);
  runtime.database = null;
});

describe('financial intent recovery queue', () => {
  it('advances through an actor-scoped ledger with bounded candidate memory', async () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const rows = Array.from({ length: 1500 }, (_, index) => ({
      id: `intent-${String(index).padStart(4, '0')}`,
      originActorKey: 'staff:queue-a',
      originActorType: 'staff',
      originActorId: 'queue-a',
      originTenantOpaqueId: 'tenant-queue',
      originTenantDatabaseName: 'LanzoDB_t_queue',
      originDeviceRef: 'device-a',
      status: 'PENDING_RECEIPT',
      projectionStatus: 'PENDING',
      createdAt: new Date(base + index).toISOString(),
      lastRecoveryAt: new Date(base + index).toISOString()
    }));
    rows.push({
      id: 'intent-other-actor', originActorKey: 'staff:queue-b', status: 'PENDING_RECEIPT',
      projectionStatus: 'PENDING', createdAt: new Date(base).toISOString()
    });
    await runtime.database.table('financial_intents').bulkAdd(rows);

    const first = await listFinancialIntentsForRecovery({ actorHandle: runtime.handle, limit: 25 });
    expect(first).toHaveLength(25);
    expect(first[0].id).toBe('intent-0000');
    expect(first.at(-1).id).toBe('intent-0024');
    expect(first.every(row => row.originActorKey === 'staff:queue-a')).toBe(true);
    expect(runtime.handle.checks).toBeGreaterThan(20);

    await runtime.database.table('financial_intents').bulkPut(first.map(row => ({
      ...row, lastRecoveryAt: '2026-12-01T00:00:00.000Z'
    })));
    const next = await listFinancialIntentsForRecovery({ actorHandle: runtime.handle, limit: 25, afterIntentId: first.at(-1).id });
    expect(next.map(row => row.id)).toEqual(rows.slice(25, 50).map(row => row.id));
    expect(next).toHaveLength(25);
  }, 30_000);

  it('rejects a partially scanned queue after authority changes during its cursor', async () => {
    await runtime.database.table('financial_intents').bulkAdd(Array.from({ length: 500 }, (_, index) => ({
      id: `pending-${index}`, originActorKey: 'staff:queue-a', status: 'PENDING_RECEIPT',
      createdAt: new Date(index).toISOString()
    })));
    runtime.handle.makeStaleAt(3);
    await expect(listFinancialIntentsForRecovery({ actorHandle: runtime.handle, limit: 25 }))
      .rejects.toMatchObject({ code: 'ACTOR_CONTEXT_STALE' });
  });

  it('aborts the coordinator pass when authority changes during candidate scanning', async () => {
    await runtime.database.table('financial_intents').put({
      id: 'intent-context-stale', originActorKey: 'staff:queue-a', originActorType: 'staff', originActorId: 'queue-a',
      originTenantOpaqueId: 'tenant-queue', originTenantDatabaseName: 'LanzoDB_t_queue', originDeviceRef: 'device-a',
      status: 'PENDING_RECEIPT'
    });
    runtime.handle.makeStaleAt(3);
    await expect(recoverCurrentFinancialIntents({ reason: 'context-stale', limit: 25 }))
      .rejects.toMatchObject({ code: 'ACTOR_CONTEXT_STALE' });
    expect(runtime.recover).not.toHaveBeenCalled();
  });

  it('filters 25 same-actor other-device rows before quota so the coordinator recovers the later authorized row', async () => {
    const base = Date.parse('2026-06-01T00:00:00.000Z');
    const owner = index => ({
      id: `intent-other-device-${String(index).padStart(2, '0')}`,
      originActorKey: 'staff:queue-a', originActorType: 'staff', originActorId: 'queue-a',
      originTenantOpaqueId: 'tenant-queue', originTenantDatabaseName: 'LanzoDB_t_queue',
      originDeviceRef: 'device-old', status: 'PENDING_RECEIPT',
      lastRecoveryAt: new Date(base + index).toISOString(), createdAt: new Date(base + index).toISOString()
    });
    const incompatible = Array.from({ length: 25 }, (_, index) => owner(index));
    const authorized = { ...owner(99), id: 'intent-z-authorized', originDeviceRef: 'device-a' };
    await runtime.database.table('financial_intents').bulkAdd([...incompatible, authorized]);
    runtime.recover.mockResolvedValue({ outcome: 'lease_held' });

    const before = await runtime.database.table('financial_intents').toArray();
    const result = await recoverCurrentFinancialIntents({ reason: 'queue-authority-check', limit: 25 });
    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toMatchObject({ outcome: 'lease_held' });
    expect(runtime.recover).toHaveBeenCalledTimes(1);
    expect(runtime.recover.mock.calls[0][0]).toMatchObject({ intentId: 'intent-z-authorized' });
    expect(await runtime.database.table('financial_intents').toArray()).toEqual(before);
  });

  it('rotates beyond active leases and pre-claim errors on later real coordinator passes', async () => {
    const base = Date.parse('2026-07-01T00:00:00.000Z');
    const rows = Array.from({ length: 27 }, (_, index) => ({
      id: `intent-${String(index).padStart(3, '0')}`,
      originActorKey: 'staff:queue-a', originActorType: 'staff', originActorId: 'queue-a',
      originTenantOpaqueId: 'tenant-queue', originTenantDatabaseName: 'LanzoDB_t_queue',
      originDeviceRef: 'device-a', status: 'PENDING_RECEIPT',
      recoveryLeaseId: index === 25 ? 'malformed-lease' : index === 26 ? 'active-lease' : null,
      recoveryLeaseUntil: index === 25 ? 'invalid-date' : index === 26
        ? new Date(Date.now() + 60_000).toISOString() : null,
      lastRecoveryAt: new Date(base + index).toISOString(), createdAt: new Date(base + index).toISOString()
    }));
    await runtime.database.table('financial_intents').bulkAdd(rows);
    runtime.recover.mockImplementation(({ intentId }) => {
      if (intentId === 'intent-025') return Promise.reject(Object.assign(new Error('lease'), { code: 'FINANCIAL_RECOVERY_LEASE_HELD' }));
      return Promise.reject(Object.assign(new Error('pre-claim read'), { code: 'LOCAL_PRECLAIM_READ_FAILED' }));
    });
    const before = await runtime.database.table('financial_intents').toArray();

    await recoverCurrentFinancialIntents({ reason: 'first-bounded-batch', limit: 25 });
    expect(runtime.recover).toHaveBeenCalledTimes(25);
    runtime.recover.mockClear();
    const second = await recoverCurrentFinancialIntents({ reason: 'next-bounded-batch', limit: 25 });
    expect(runtime.recover).toHaveBeenCalledTimes(25);
    expect(runtime.recover.mock.calls.slice(0, 2).map(([options]) => options.intentId)).toEqual(['intent-025', 'intent-026']);
    expect(second.results.slice(0, 2).map(row => row.intentId)).toEqual(['intent-025', 'intent-026']);
    expect(await runtime.database.table('financial_intents').toArray()).toEqual(before);
  });

  it('makes coordinator progress through 1,500 durable rows without date or lease mutations', async () => {
    runtime.handle = makeHandle('queue-1500');
    const base = Date.parse('2026-08-01T00:00:00.000Z');
    const rows = Array.from({ length: 1500 }, (_, index) => ({
      id: `intent-${String(index).padStart(4, '0')}`,
      originActorKey: 'staff:queue-1500', originActorType: 'staff', originActorId: 'queue-1500',
      originTenantOpaqueId: 'tenant-queue', originTenantDatabaseName: 'LanzoDB_t_queue',
      originDeviceRef: 'device-a', status: 'PENDING_RECEIPT', recoveryLeaseId: null,
      lastRecoveryAt: new Date(base + index).toISOString(), createdAt: new Date(base + index).toISOString()
    }));
    await runtime.database.table('financial_intents').bulkAdd(rows);
    runtime.recover.mockRejectedValue(Object.assign(new Error('lease/read not available'), { code: 'FINANCIAL_RECOVERY_LEASE_HELD' }));
    const before = await runtime.database.table('financial_intents').toArray();

    await recoverCurrentFinancialIntents({ reason: 'large-ledger-first-pass', limit: 25 });
    expect(runtime.recover).toHaveBeenCalledTimes(25);
    const firstBatch = runtime.recover.mock.calls.map(([options]) => options.intentId);
    expect(firstBatch[0]).toBe('intent-0000');
    expect(firstBatch.at(-1)).toBe('intent-0024');
    runtime.recover.mockClear();
    await recoverCurrentFinancialIntents({ reason: 'large-ledger-next-pass', limit: 25 });
    const secondBatch = runtime.recover.mock.calls.map(([options]) => options.intentId);
    expect(secondBatch).toHaveLength(25);
    expect(secondBatch[0]).toBe('intent-0025');
    expect(secondBatch.at(-1)).toBe('intent-0049');
    expect(await runtime.database.table('financial_intents').toArray()).toEqual(before);
  }, 30_000);
});
