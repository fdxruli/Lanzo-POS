import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  database: null,
  handle: {
    actorKey: 'admin:actor-a',
    actorType: 'admin',
    actorId: 'actor-a',
    sessionId: 'session-a',
    generation: 1,
    deviceRef: 'device-a',
    tenant: { opaqueId: 'tenant-a', databaseName: 'LanzoDB_t_tenant-a', generation: 1 },
    assertCurrent: vi.fn()
  }
}));

vi.mock('../../db/dexie', () => ({
  STORES: {
    FINANCIAL_INTENTS: 'financial_intents', SALES: 'sales',
    TRANSACTION_LOG: 'transaction_log', SYNC_CACHE: 'sync_cache'
  },
  db: {
    table: (name) => runtime.database.table(name),
    transaction: (...args) => runtime.database.transaction(...args)
  }
}));

vi.mock('../../auth/actorRuntimeController', () => ({
  actorRuntimeController: { capture: () => runtime.handle }
}));

vi.mock('../../sync/posSyncClient', () => ({
  buildPosSyncAuthContext: vi.fn(async () => ({
    licenseKey: 'fixture-license',
    deviceFingerprint: 'device-a',
    securityToken: 'fixture-security-token',
    staffSessionToken: 'fixture-staff-session'
  }))
}));

vi.mock('../../supabase', () => ({
  supabaseClient: { rpc: vi.fn() }
}));

import {
  FINANCIAL_INTENT_STATUS,
  FINANCIAL_PROJECTION_STATUS,
  getFinancialIntent,
  runFinancialProjectionUnderLease
} from '../financialIntentLedger';
import { retryFinancialIntentProjection } from '../financialProjectionRepair';
import { applyFinancialProjection, registerFinancialProjectionHandler } from '../financialProjectionRegistry';
import { registerCheckoutProjectionAdmissionGuard } from '../checkoutProjectionAdmission';

const intentId = 'intent-projection-race';

const makeIntent = () => ({
  id: intentId,
  ledgerVersion: 1,
  operationType: 'sale.cashier',
  idempotencyKey: 'projection-race-k',
  requestHash: 'projection-race-h',
  requestContractVersion: 1,
  requestPayload: { sale: { id: 'sale-1', local_sale_id: 'sale-1' }, items: [], payments: [] },
  canonicalRequest: { sale: { id: 'sale-1', local_sale_id: 'sale-1' }, items: [], payments: [] },
  originActorKey: runtime.handle.actorKey,
  originActorType: runtime.handle.actorType,
  originActorId: runtime.handle.actorId,
  originActorSessionId: runtime.handle.sessionId,
  originActorGeneration: runtime.handle.generation,
  originTenantOpaqueId: runtime.handle.tenant.opaqueId,
  originTenantDatabaseName: runtime.handle.tenant.databaseName,
  originTenantGeneration: runtime.handle.tenant.generation,
  originDeviceRef: runtime.handle.deviceRef,
  cashSessionId: null,
  cashStationId: 'station-a',
  status: FINANCIAL_INTENT_STATUS.COMPLETED,
  dispatchAttemptCount: 1,
  projectionStatus: FINANCIAL_PROJECTION_STATUS.PENDING,
  projectionErrorCode: null,
  responsePayload: { success: true, sale: { id: 'cloud-sale-1' } },
  createdAt: '2026-08-30T10:00:00.000Z',
  updatedAt: '2026-08-30T10:00:00.000Z',
  recoveryLeaseId: null,
  recoveryLeaseUntil: null,
  recoveryAttemptCount: 0,
  lastRecoveryAt: null,
  lastRecoveryCode: null
});

const seedIntent = async () => {
  await runtime.database.table('financial_intents').put(makeIntent());
  await runtime.database.table('sales').put({
    id: 'sale-1', status: 'open', isLockedForCheckout: true,
    checkoutAttemptId: 'attempt-a', checkoutDraft: true, checkoutRecoveryVersion: 1,
    checkoutActorKey: runtime.handle.actorKey, checkoutDeviceRef: runtime.handle.deviceRef,
    checkoutTenantOpaqueId: runtime.handle.tenant.opaqueId,
    checkoutTenantDatabaseName: runtime.handle.tenant.databaseName,
    checkoutParkedAttemptId: null
  });
};

const openDatabase = async () => {
  const name = `lanzo-projection-race-${crypto.randomUUID()}`;
  const database = new Dexie(name);
  database.version(1).stores({
    financial_intents: 'id, &idempotencyKey', sales: 'id, status',
    transaction_log: 'id, status, timestamp', sync_cache: 'key'
  });
  await database.open();
  runtime.database = database;
  await seedIntent();
};

beforeEach(async () => {
  runtime.handle.assertCurrent.mockClear();
  await openDatabase();
});

afterEach(async () => {
  vi.useRealTimers();
  const database = runtime.database;
  runtime.database = null;
  if (database?.isOpen()) database.close();
  if (database) await Dexie.delete(database.name);
});

describe('financial projection real Dexie ownership', () => {
  it('keeps a completed receipt projection pending while another same-context checkout is active', async () => {
    const sales = runtime.database.table('sales');
    await sales.put({
      id: 'sale-b', status: 'open', isLockedForCheckout: true, checkoutAttemptId: 'attempt-b',
      checkoutDraft: true, checkoutRecoveryVersion: 1, checkoutActorKey: runtime.handle.actorKey,
      checkoutDeviceRef: runtime.handle.deviceRef,
      checkoutTenantOpaqueId: runtime.handle.tenant.opaqueId,
      checkoutTenantDatabaseName: runtime.handle.tenant.databaseName,
      checkoutParkedAttemptId: null
    });
    const handler = vi.fn(async () => ({ applied: true }));
    const unregister = registerFinancialProjectionHandler('sale.cashier', handler);

    try {
      await expect(runFinancialProjectionUnderLease({
        intentId, actorHandle: runtime.handle, leaseMs: 5000, project: applyFinancialProjection
      })).resolves.toMatchObject({ outcome: 'projection_deferred', reason: 'CHECKOUT_PROJECTION_DEFERRED_ACTIVE_ORDER' });
      expect(handler).not.toHaveBeenCalled();
      expect(await getFinancialIntent(intentId)).toMatchObject({
        status: FINANCIAL_INTENT_STATUS.COMPLETED,
        projectionStatus: FINANCIAL_PROJECTION_STATUS.PENDING,
        recoveryLeaseId: null
      });

      await sales.delete('sale-b');
      await expect(runFinancialProjectionUnderLease({
        intentId, actorHandle: runtime.handle, leaseMs: 5000, project: applyFinancialProjection
      })).resolves.toMatchObject({ outcome: 'projection_applied' });
      expect(handler).toHaveBeenCalledOnce();
      expect(await getFinancialIntent(intentId)).toMatchObject({
        status: FINANCIAL_INTENT_STATUS.COMPLETED,
        projectionStatus: FINANCIAL_PROJECTION_STATUS.APPLIED,
        recoveryLeaseId: null
      });
    } finally {
      unregister();
    }
  });

  it('serializes checkout lock acquisition with projection admission and writes', async () => {
    const sales = runtime.database.table('sales');
    const activeOrder = {
      id: 'sale-b', status: 'open', isLockedForCheckout: true, checkoutAttemptId: 'attempt-b',
      checkoutDraft: true, checkoutRecoveryVersion: 1, checkoutActorKey: runtime.handle.actorKey,
      checkoutDeviceRef: runtime.handle.deviceRef,
      checkoutTenantOpaqueId: runtime.handle.tenant.opaqueId,
      checkoutTenantDatabaseName: runtime.handle.tenant.databaseName,
      checkoutParkedAttemptId: null
    };

    let releaseProjection;
    let markProjectionStarted;
    const projectionStarted = new Promise(resolve => { markProjectionStarted = resolve; });
    const projectionGate = new Promise(resolve => { releaseProjection = resolve; });
    const events = [];
    const project = vi.fn(async () => {
      events.push('projection-started');
      markProjectionStarted();
      await Dexie.waitFor(projectionGate);
      events.push('projection-finished');
      return { applied: true };
    });
    const firstProjection = runFinancialProjectionUnderLease({
      intentId, actorHandle: runtime.handle, leaseMs: 5000, project
    });
    await projectionStarted;

    const firstCheckoutLock = runtime.database.transaction('rw', sales, async () => {
      await sales.put(activeOrder);
      events.push('checkout-lock-written');
    });
    releaseProjection();
    await expect(firstProjection).resolves.toMatchObject({ outcome: 'projection_applied' });
    await firstCheckoutLock;
    expect(events.indexOf('projection-finished')).toBeLessThan(events.indexOf('checkout-lock-written'));
  });

  it.each([
    ['another operator', { checkoutActorKey: 'admin:actor-b' }],
    ['another device', { checkoutDeviceRef: 'device-b' }],
    ['another business', { checkoutTenantOpaqueId: 'tenant-b', checkoutTenantDatabaseName: 'LanzoDB_t_tenant-b' }],
    ['a parked review', { checkoutParkedAttemptId: 'attempt-b' }],
    ['a closed historical order', { status: 'closed' }]
  ])('does not defer a projection for %s', async (_label, override) => {
    const sales = runtime.database.table('sales');
    await sales.put({
      id: 'sale-b', status: 'open', isLockedForCheckout: true, checkoutAttemptId: 'attempt-b',
      checkoutDraft: true, checkoutRecoveryVersion: 1, checkoutActorKey: runtime.handle.actorKey,
      checkoutDeviceRef: runtime.handle.deviceRef,
      checkoutTenantOpaqueId: runtime.handle.tenant.opaqueId,
      checkoutTenantDatabaseName: runtime.handle.tenant.databaseName,
      checkoutParkedAttemptId: null,
      ...override
    });
    const handler = vi.fn(async () => ({ applied: true }));
    const unregister = registerFinancialProjectionHandler('sale.cashier', handler);

    try {
      await expect(runFinancialProjectionUnderLease({
        intentId, actorHandle: runtime.handle, leaseMs: 5000, project: applyFinancialProjection
      })).resolves.toMatchObject({ outcome: 'projection_applied' });
      expect(handler).toHaveBeenCalledOnce();
    } finally {
      unregister();
    }
  });

  it('keeps the completed projection pending when checkout admission coverage fails', async () => {
    const originalTransaction = runtime.database.transaction.bind(runtime.database);
    const transactionSpy = vi.spyOn(runtime.database, 'transaction').mockImplementation(function (...args) {
      const scope = Array.isArray(args[1]) ? args[1] : [args[1]];
      if (scope.some(table => table?.name === 'sales')) {
        return Promise.reject(new Error('synthetic cursor failure'));
      }
      return originalTransaction(...args);
    });
    const handler = vi.fn(async () => ({ applied: true }));
    const unregister = registerFinancialProjectionHandler('sale.cashier', handler);
    try {
      await expect(runFinancialProjectionUnderLease({
        intentId, actorHandle: runtime.handle, leaseMs: 5000, project: applyFinancialProjection
      })).resolves.toMatchObject({ outcome: 'projection_deferred', reason: 'CHECKOUT_PROJECTION_DEFERRED_STORAGE_UNAVAILABLE' });
      expect(handler).not.toHaveBeenCalled();
      expect(await getFinancialIntent(intentId)).toMatchObject({
        status: FINANCIAL_INTENT_STATUS.COMPLETED,
        projectionStatus: FINANCIAL_PROJECTION_STATUS.PENDING,
        recoveryLeaseId: null
      });
    } finally {
      transactionSpy.mockRestore();
      unregister();
    }
  });

  it('defers an external coordinator projection when the POS action generation changes while Dexie admission waits', async () => {
    let generation = 1;
    let checks = 0;
    const unregisterGuard = registerCheckoutProjectionAdmissionGuard({
      capture: () => ({ generation }),
      isCurrent: token => {
        checks += 1;
        if (checks === 2) generation = 2;
        return token.generation === generation;
      }
    });
    const handler = vi.fn(async () => ({ applied: true }));
    const unregisterHandler = registerFinancialProjectionHandler('sale.cashier', handler);
    try {
      await expect(runFinancialProjectionUnderLease({
        intentId, actorHandle: runtime.handle, leaseMs: 5000, project: applyFinancialProjection
      })).resolves.toMatchObject({
        outcome: 'projection_deferred', reason: 'CHECKOUT_PROJECTION_DEFERRED_ACTIVE_ORDER'
      });
      expect(checks).toBeGreaterThanOrEqual(2);
      expect(handler).not.toHaveBeenCalled();
      expect(await getFinancialIntent(intentId)).toMatchObject({
        status: FINANCIAL_INTENT_STATUS.COMPLETED,
        projectionStatus: FINANCIAL_PROJECTION_STATUS.PENDING,
        recoveryLeaseId: null
      });
    } finally {
      unregisterGuard();
      unregisterHandler();
    }
  });

  it('holds the recovery lease through synchronous projection', async () => {
    let releaseSynchronousProjection;
    let markSynchronousStarted;
    const synchronousStarted = new Promise((resolve) => { markSynchronousStarted = resolve; });
    const synchronousGate = new Promise((resolve) => { releaseSynchronousProjection = resolve; });
    let snapshotCalls = 0;
    let payloadCalls = 0;
    const synchronousProject = vi.fn(async () => {
      markSynchronousStarted();
      await Dexie.waitFor(synchronousGate);
      snapshotCalls += 1;
      payloadCalls += 1;
      return { owner: 'synchronous' };
    });

    const synchronousPromise = runFinancialProjectionUnderLease({
      intentId,
      actorHandle: runtime.handle,
      leaseMs: 5000,
      project: synchronousProject
    });
    await synchronousStarted;

    releaseSynchronousProjection();
    await expect(synchronousPromise).resolves.toMatchObject({ outcome: 'projection_applied' });

    expect(snapshotCalls).toBe(1);
    expect(payloadCalls).toBe(1);
    expect(synchronousProject).toHaveBeenCalledWith(expect.objectContaining({
      recoveryLeaseId: expect.stringMatching(/^financial:v1:/)
    }));
    expect(await getFinancialIntent(intentId)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.COMPLETED,
      projectionStatus: FINANCIAL_PROJECTION_STATUS.APPLIED,
      recoveryLeaseId: null
    });
  });

  it('holds the recovery lease through background projection repair', async () => {
    let releaseBackgroundProjection;
    let markBackgroundStarted;
    const backgroundStarted = new Promise((resolve) => { markBackgroundStarted = resolve; });
    const backgroundGate = new Promise((resolve) => { releaseBackgroundProjection = resolve; });
    let handlerCalls = 0;
    const backgroundProject = vi.fn(async () => {
      markBackgroundStarted();
      await Dexie.waitFor(backgroundGate);
      handlerCalls += 1;
      return { owner: 'background' };
    });
    const backgroundPromise = retryFinancialIntentProjection({
      intentId,
      actorHandle: runtime.handle,
      leaseMs: 5000,
      project: backgroundProject
    });
    await backgroundStarted;

    releaseBackgroundProjection();
    await expect(backgroundPromise).resolves.toMatchObject({ outcome: 'projection_applied' });
    expect(handlerCalls).toBe(1);
    expect(await getFinancialIntent(intentId)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.COMPLETED,
      projectionStatus: FINANCIAL_PROJECTION_STATUS.APPLIED,
      recoveryLeaseId: null
    });
  });

  it('fails closed when a projection lease expires and another owner takes over', async () => {
    const baseTime = Date.now();
    let releaseStaleProjection;
    let markStaleStarted;
    const staleStarted = new Promise((resolve) => { markStaleStarted = resolve; });
    const staleGate = new Promise((resolve) => { releaseStaleProjection = resolve; });
    const staleProject = vi.fn(async () => {
      markStaleStarted();
      await staleGate;
      return { owner: 'stale' };
    });
    const replacementProject = vi.fn(async () => ({ owner: 'replacement' }));

    const stalePromise = runFinancialProjectionUnderLease({
      intentId,
      actorHandle: runtime.handle,
      leaseMs: 1000,
      currentTime: baseTime,
      project: staleProject
    });
    await staleStarted;

    await expect(runFinancialProjectionUnderLease({
      intentId,
      actorHandle: runtime.handle,
      leaseMs: 5000,
      currentTime: baseTime + 2000,
      project: replacementProject
    })).resolves.toMatchObject({ outcome: 'projection_applied' });

    releaseStaleProjection();
    await expect(stalePromise).rejects.toThrow('FINANCIAL_RECOVERY_LEASE_LOST');
    expect(await getFinancialIntent(intentId)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.COMPLETED,
      projectionStatus: FINANCIAL_PROJECTION_STATUS.APPLIED,
      recoveryLeaseId: null
    });
    expect(replacementProject).toHaveBeenCalledOnce();
  });

  it('rejects a replacement between acquisition and the projector read without invoking projection', async () => {
    const baseTime = Date.now();
    const table = runtime.database.table('financial_intents');
    const originalGet = table.get.bind(table);
    let reads = 0;
    let replacementWritten = false;
    const localProjectionWrites = [];
    const project = vi.fn(async ({ recoveryLeaseId }) => {
      localProjectionWrites.push({ leaseId: recoveryLeaseId });
    });
    const get = vi.spyOn(table, 'get').mockImplementation(async key => {
      reads += 1;
      // The first read is the caller's initial intent; the second occurs in
      // claimFinancialIntentRecovery. Replace that exact acquired lease
      // before runFinancialProjectionUnderLease performs its second read.
      if (reads === 3 && !replacementWritten) {
        replacementWritten = true;
        await table.update(intentId, {
          recoveryLeaseId: 'replacement-owner-lease',
          recoveryLeaseUntil: new Date(baseTime + 60_000).toISOString()
        });
      }
      return originalGet(key);
    });

    try {
      await expect(runFinancialProjectionUnderLease({
        intentId,
        actorHandle: runtime.handle,
        leaseMs: 5000,
        currentTime: baseTime,
        project
      })).rejects.toMatchObject({ code: 'FINANCIAL_RECOVERY_LEASE_HELD' });
    } finally {
      get.mockRestore();
    }

    expect(replacementWritten).toBe(true);
    expect(project).not.toHaveBeenCalled();
    expect(localProjectionWrites).toEqual([]);
    expect(await getFinancialIntent(intentId)).toMatchObject({
      status: FINANCIAL_INTENT_STATUS.COMPLETED,
      projectionStatus: FINANCIAL_PROJECTION_STATUS.PENDING,
      recoveryLeaseId: 'replacement-owner-lease',
      recoveryLeaseUntil: new Date(baseTime + 60_000).toISOString()
    });
  });
});
