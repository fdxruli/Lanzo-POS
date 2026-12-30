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
    transaction: (...args) => runtime.database.transaction(...args),
    isOpen: () => runtime.database.isOpen(),
    open: (...args) => runtime.database.open(...args)
  }
}));

vi.mock('../../auth/actorRuntimeController', () => ({
  actorRuntimeController: { capture: () => runtime.handle, subscribe: () => () => {} }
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
import { salesCloudLocalRepository } from '../../salesCloud/salesCloudLocalRepository';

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
  responsePayload: {
    success: true,
    sale: { id: 'cloud-sale-1', local_sale_id: 'sale-1', status: 'closed', source_mode: 'cloud_committed', cloud_folio: 'F-1001', total: '100' },
    payments: [{ id: 'payment-1', sale_id: 'cloud-sale-1', amount: '100', method: 'cash' }]
  },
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
    checkoutActorGeneration: runtime.handle.generation,
    checkoutTenantOpaqueId: runtime.handle.tenant.opaqueId,
    checkoutTenantDatabaseName: runtime.handle.tenant.databaseName,
    checkoutParkedAttemptId: null,
    checkoutFinancialIntentId: intentId,
    checkoutFinancialIdempotencyKey: 'projection-race-k'
  });
};

const projectCommittedSale = async ({ responsePayload, actorHandle, projectionLease }) => (
  salesCloudLocalRepository.saveCloudCommittedSaleSnapshot({
    localSale: { id: 'sale-1', checkoutDraft: true, isSaved: false, checkoutRecoveryVersion: 1 },
    response: responsePayload,
    actorHandle,
    projectionLease
  })
);

const openDatabase = async () => {
  const name = `lanzo-projection-race-${crypto.randomUUID()}`;
  const database = new Dexie(name);
  database.version(1).stores({
    financial_intents: 'id, &idempotencyKey', sales: 'id, status, cloudSaleId',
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

  it('projects the original receipt for its still-owned parked checkout', async () => {
    await runtime.database.table('sales').update('sale-1', {
      checkoutParkedAttemptId: 'attempt-a'
    });
    const handler = vi.fn(projectCommittedSale);
    const unregister = registerFinancialProjectionHandler('sale.cashier', handler);
    try {
      await expect(runFinancialProjectionUnderLease({
        intentId, actorHandle: runtime.handle, leaseMs: 5000, project: applyFinancialProjection
      })).resolves.toMatchObject({ outcome: 'projection_applied' });

      expect(handler).toHaveBeenCalledOnce();
      expect(await runtime.database.table('sales').get('sale-1')).toMatchObject({
        status: 'closed', sourceMode: 'cloud_committed', cloudSaleId: 'cloud-sale-1'
      });
      expect(await getFinancialIntent(intentId)).toMatchObject({
        status: FINANCIAL_INTENT_STATUS.COMPLETED,
        projectionStatus: FINANCIAL_PROJECTION_STATUS.APPLIED,
        recoveryLeaseId: null
      });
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

  it('preserves legacy sale projection without applying the direct checkout lease contract', async () => {
    await runtime.database.table('sales').put({
      id: 'sale-1', status: 'closed', sourceMode: 'cloud_committed', cloudSaleId: 'cloud-sale-1'
    });
    const handler = vi.fn(async () => ({ applied: true }));
    const unregister = registerFinancialProjectionHandler('sale.cashier', handler);
    try {
      await expect(runFinancialProjectionUnderLease({
        intentId, actorHandle: runtime.handle, leaseMs: 5000, project: applyFinancialProjection
      })).resolves.toMatchObject({ outcome: 'projection_applied', result: { applied: true } });
      expect(handler).toHaveBeenCalledOnce();
      expect(handler.mock.calls[0][0]).not.toHaveProperty('projectionLease');
    } finally {
      unregister();
    }
  });

  it('does not let incomplete direct checkout identity bypass the projection lease guard', async () => {
    await runtime.database.table('sales').update('sale-1', {
      checkoutActorKey: null
    });
    const handler = vi.fn(async () => ({ applied: true }));
    const unregister = registerFinancialProjectionHandler('sale.cashier', handler);
    try {
      await expect(runFinancialProjectionUnderLease({
        intentId, actorHandle: runtime.handle, leaseMs: 5000, project: applyFinancialProjection
      })).resolves.toMatchObject({ outcome: 'projection_deferred', reason: 'CHECKOUT_PROJECTION_DEFERRED_STORAGE_UNAVAILABLE' });
      expect(handler).not.toHaveBeenCalled();
      expect(await runtime.database.table('sales').get('sale-1')).toMatchObject({
        status: 'open', isLockedForCheckout: true, checkoutActorKey: null,
        checkoutFinancialIntentId: intentId
      });
      expect(await getFinancialIntent(intentId)).toMatchObject({
        projectionStatus: FINANCIAL_PROJECTION_STATUS.PENDING, recoveryLeaseId: null
      });
    } finally {
      unregister();
    }
  });

  it('fails closed when a projection lease expires and another owner takes over', async () => {
    const baseTime = Date.now();
    await runtime.database.table('financial_intents').update(intentId, { operationType: 'cash.movement' });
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

    const result = await runFinancialProjectionUnderLease({
      intentId,
      actorHandle: runtime.handle,
      leaseMs: 5000,
      currentTime: baseTime + 2000,
      project: replacementProject
    });
    expect(result).toMatchObject({ outcome: 'projection_applied' });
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

  it('rejects stale owner A before the Dexie projection transaction after B takes the successor lease', async () => {
    const baseTime = Date.now();
    const originalTransaction = runtime.database.transaction.bind(runtime.database);
    let markAWaiting;
    let releaseA;
    const aWaiting = new Promise(resolve => { markAWaiting = resolve; });
    const aGate = new Promise(resolve => { releaseA = resolve; });
    let heldA = false;
    const transactionSpy = vi.spyOn(runtime.database, 'transaction').mockImplementation(function (...args) {
      const scope = Array.isArray(args[1]) ? args[1] : [args[1]];
      if (!heldA && scope.some(table => table?.name === 'sales')) {
        heldA = true;
        markAWaiting();
        return Dexie.waitFor(aGate).then(() => originalTransaction(...args));
      }
      return originalTransaction(...args);
    });
    const project = vi.fn(projectCommittedSale);
    const unregister = registerFinancialProjectionHandler('sale.cashier', project);
    const ownerA = runFinancialProjectionUnderLease({
      intentId, actorHandle: runtime.handle, leaseMs: 1000, currentTime: baseTime, project: applyFinancialProjection
    });

    try {
      await aWaiting;
      const replacementResult = await runFinancialProjectionUnderLease({
        intentId, actorHandle: runtime.handle, leaseMs: 5000, currentTime: baseTime + 2000, project: applyFinancialProjection
      });
      expect(replacementResult).toMatchObject({ outcome: 'projection_applied' });
      expect(await runtime.database.table('sales').get('sale-1')).toMatchObject({
        status: 'closed', sourceMode: 'cloud_committed', cloudSaleId: 'cloud-sale-1', folio: 'F-1001'
      });
      expect(await runtime.database.table('transaction_log').count()).toBe(1);
      expect(await getFinancialIntent(intentId)).toMatchObject({
        status: FINANCIAL_INTENT_STATUS.COMPLETED,
        projectionStatus: FINANCIAL_PROJECTION_STATUS.APPLIED,
        recoveryLeaseId: null
      });

      releaseA();
      await expect(ownerA).rejects.toMatchObject({
        code: expect.stringMatching(/^FINANCIAL_RECOVERY_LEASE_(?:HELD|LOST|EXPIRED)$/)
      });
      expect(project).toHaveBeenCalledOnce();
      expect(await runtime.database.table('sales').get('sale-1')).toMatchObject({
        status: 'closed', sourceMode: 'cloud_committed', cloudSaleId: 'cloud-sale-1', folio: 'F-1001'
      });
      expect(await runtime.database.table('transaction_log').count()).toBe(1);
      expect(await runtime.database.table('financial_intents').get(intentId)).toMatchObject({
        projectionStatus: FINANCIAL_PROJECTION_STATUS.APPLIED,
        recoveryLeaseId: null,
        dispatchAttemptCount: 1
      });
    } finally {
      if (heldA) releaseA();
      transactionSpy.mockRestore();
      unregister();
    }
  });

  it('rejects an expired lease inside the projection transaction and keeps the sale untouched', async () => {
    const baseTime = Date.now();
    const project = vi.fn(async ({ responsePayload, actorHandle, projectionLease }) => {
      const result = await projectCommittedSale({ responsePayload, actorHandle, projectionLease });
      vi.setSystemTime(baseTime + 2000);
      return result;
    });
    const unregister = registerFinancialProjectionHandler('sale.cashier', project);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(baseTime);
    try {
      await expect(runFinancialProjectionUnderLease({
        intentId, actorHandle: runtime.handle, leaseMs: 1000, currentTime: baseTime, project: applyFinancialProjection
      })).rejects.toMatchObject({ code: 'FINANCIAL_RECOVERY_LEASE_EXPIRED' });
      expect(project).toHaveBeenCalledOnce();
      expect(await runtime.database.table('sales').get('sale-1')).toMatchObject({
        status: 'open', isLockedForCheckout: true, checkoutAttemptId: 'attempt-a'
      });
      expect(await runtime.database.table('transaction_log').count()).toBe(0);
      expect(await runtime.database.table('financial_intents').get(intentId)).toMatchObject({
        status: FINANCIAL_INTENT_STATUS.COMPLETED,
        projectionStatus: FINANCIAL_PROJECTION_STATUS.PENDING,
        dispatchAttemptCount: 1
      });
    } finally {
      vi.useRealTimers();
      unregister();
    }
  });

  it.each(['before projector', 'after projector before transaction return'])(
    'revalidates the recovery lease after the final SALES read %s', async phase => {
      const baseTime = Date.now();
      let projectionFinished = false;
      let leaseExpiredAtSalesRead = false;
      const handler = vi.fn(async args => {
        const result = await projectCommittedSale(args);
        projectionFinished = true;
        return result;
      });
      const unregister = registerFinancialProjectionHandler('sale.cashier', handler);
      const originalTransaction = runtime.database.transaction.bind(runtime.database);
      const transactionSpy = vi.spyOn(runtime.database, 'transaction').mockImplementation(function (...args) {
        const callback = args.at(-1);
        if (typeof callback !== 'function') return originalTransaction(...args);
        return originalTransaction(...args.slice(0, -1), async transaction => {
          const transactionSales = transaction.table('sales');
          const originalGet = transactionSales.get.bind(transactionSales);
          let salesReads = 0;
          transactionSales.get = async (...getArgs) => {
            const result = await originalGet(...getArgs);
            salesReads += 1;
            const isLastPreProjectionRead = phase === 'before projector' && salesReads === 2;
            const isLastPostProjectionRead = phase === 'after projector before transaction return' && projectionFinished;
            if (!leaseExpiredAtSalesRead && (isLastPreProjectionRead || isLastPostProjectionRead)) {
              leaseExpiredAtSalesRead = true;
              vi.setSystemTime(baseTime + 2000);
            }
            return result;
          };
          return callback(transaction);
        });
      });

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(baseTime);
      try {
        await expect(runFinancialProjectionUnderLease({
          intentId,
          actorHandle: runtime.handle,
          leaseMs: 1000,
          currentTime: baseTime,
          project: applyFinancialProjection
        })).rejects.toMatchObject({ code: 'FINANCIAL_RECOVERY_LEASE_EXPIRED' });

        expect(leaseExpiredAtSalesRead).toBe(true);
        if (phase === 'before projector') expect(handler).not.toHaveBeenCalled();
        else expect(handler).toHaveBeenCalledOnce();
        expect(await runtime.database.table('sales').get('sale-1')).toMatchObject({
          status: 'open', isLockedForCheckout: true, checkoutAttemptId: 'attempt-a'
        });
        expect(await runtime.database.table('transaction_log').count()).toBe(0);
        expect(await runtime.database.table('financial_intents').get(intentId)).toMatchObject({
          status: FINANCIAL_INTENT_STATUS.COMPLETED,
          projectionStatus: FINANCIAL_PROJECTION_STATUS.PENDING,
          dispatchAttemptCount: 1,
          recoveryLeaseId: null
        });

        await expect(runFinancialProjectionUnderLease({
          intentId,
          actorHandle: runtime.handle,
          leaseMs: 5000,
          currentTime: Date.now(),
          project: applyFinancialProjection
        })).resolves.toMatchObject({ outcome: 'projection_applied' });
        expect(handler).toHaveBeenCalledTimes(phase === 'before projector' ? 1 : 2);
        expect(await runtime.database.table('sales').get('sale-1')).toMatchObject({
          status: 'closed', sourceMode: 'cloud_committed', cloudSaleId: 'cloud-sale-1', folio: 'F-1001'
        });
        expect(await runtime.database.table('transaction_log').count()).toBe(1);
        expect(await runtime.database.table('financial_intents').get(intentId)).toMatchObject({
          status: FINANCIAL_INTENT_STATUS.COMPLETED,
          projectionStatus: FINANCIAL_PROJECTION_STATUS.APPLIED,
          dispatchAttemptCount: 1,
          recoveryLeaseId: null
        });
      } finally {
        transactionSpy.mockRestore();
        vi.useRealTimers();
        unregister();
      }
    }
  );
});
