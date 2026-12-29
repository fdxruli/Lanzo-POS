import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ database: null, handle: null, afterPage: null, writerPromise: null, transactionWasActive: false }));

vi.mock('../../db/dexie', () => ({
  STORES: { FINANCIAL_INTENTS: 'financial_intents' },
  db: {
    table: (name) => {
      const table = runtime.database.table(name);
      if (!table.__financialObservabilityInstrumented) {
        const originalWhere = table.where.bind(table);
        const wrapCollection = (collection) => new Proxy(collection, {
          get(target, property) {
            if (property === 'toArray') {
              return async () => {
                const rows = await target.toArray();
                await runtime.afterPage?.();
                return rows;
              };
            }
            if (property === 'offset' || property === 'limit') {
              return (...args) => wrapCollection(target[property](...args));
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          }
        });
        table.where = (index) => {
          const clause = originalWhere(index);
          return new Proxy(clause, {
            get(target, property) {
              if (property === 'equals') return (value) => wrapCollection(target.equals(value));
              const result = Reflect.get(target, property, target);
              return typeof result === 'function' ? result.bind(target) : result;
            }
          });
        };
        Object.defineProperty(table, '__financialObservabilityInstrumented', { value: true });
      }
      return table;
    },
    transaction: (...args) => runtime.database.transaction(...args)
  }
}));
vi.mock('../../auth/actorRuntimeController', () => ({ actorRuntimeController: { capture: () => runtime.handle }, createActorKey: (type, id) => { if (!['admin', 'staff'].includes(type) || !id) throw new Error('invalid'); return `${type}:${id}`; } }));
vi.mock('../financialIntentLedger', () => ({
  assertFinancialIntentRecoveryAuthority(row, handle) {
    handle.assertCurrent();
    if (row.originActorKey !== handle.actorKey || row.originTenantOpaqueId !== handle.tenant.opaqueId || row.originTenantDatabaseName !== handle.tenant.databaseName) {
      throw new Error('FINANCIAL_RECOVERY_ORIGIN_MISMATCH');
    }
  }
}));

import { getFinancialDiagnosticSnapshot, scanCashMovementPreflight } from '../financialIntentObservability';

let databaseName;

const makeHandle = () => ({
  actorKey: 'admin:a', actorType: 'admin', actorId: 'a', deviceRef: 'device-a',
  tenant: { opaqueId: 'tenant-a', databaseName: 'LanzoDB_t_tenant-a', generation: 1 },
  assertCurrent: vi.fn()
});

const makeRow = (id, status = 'COMPLETED') => ({
  id, status, ledgerVersion: 1, operationType: 'sale.cashier',
  idempotencyKey: `idempotency-${id}`, requestHash: `hash-${id}`, requestContractVersion: 1,
  projectionStatus: 'APPLIED', dispatchAttemptCount: 1, recoveryAttemptCount: 0,
  originActorKey: 'admin:a', originActorType: 'admin', originActorId: 'a',
  originTenantOpaqueId: 'tenant-a', originTenantDatabaseName: 'LanzoDB_t_tenant-a', originDeviceRef: 'device-a',
  createdAt: '2026-08-22T19:00:00.000Z', updatedAt: '2026-08-22T19:10:00.000Z'
});

beforeEach(async () => {
  databaseName = `financial-observability-snapshot-${crypto.randomUUID()}`;
  runtime.database = new Dexie(databaseName);
  runtime.database.version(1).stores({ financial_intents: 'id,status,[originActorKey+status]' });
  await runtime.database.open();
  runtime.handle = makeHandle();
  runtime.afterPage = null;
  runtime.writerPromise = null;
  runtime.transactionWasActive = false;
});

afterEach(async () => {
  runtime.database?.close();
  await Dexie.delete(databaseName);
  runtime.database = null;
});

describe('financial diagnostics Dexie snapshot consistency', () => {
  it('scans the full primary key cursor and preserves ambiguity for missing identity', async () => {
    const rows = Array.from({ length: 1200 }, (_, i) => ({ ...makeRow(`cash-${String(i).padStart(4, '0')}`), operationType: 'cash.movement', cashSessionId: 'turn-a', originTenantGeneration: 1 }));
    await runtime.database.table('financial_intents').bulkAdd([...rows, { ...rows[0], id: 'z-blocker', idempotencyKey: 'z-key', status: 'COMPLETED', projectionStatus: 'FAILED' }]);
    let result = await scanCashMovementPreflight({ actorHandle: runtime.handle, cashSessionId: 'turn-a' });
    expect(result).toMatchObject({ complete: true, ambiguous: false });
    expect(result.blocking.map(row => row.intentId)).toEqual(['z-blocker']);
    await runtime.database.table('financial_intents').delete('z-blocker');
    result = await scanCashMovementPreflight({ actorHandle: runtime.handle, cashSessionId: 'turn-a' });
    expect(result).toMatchObject({ complete: true, ambiguous: false, blocking: [] });
    for (const field of ['cashSessionId', 'originActorKey', 'operationType']) {
      const incomplete = { ...rows[0], id: `missing-${field}`, idempotencyKey: `missing-${field}`, status: 'PENDING_RECEIPT' };
      delete incomplete[field];
      await runtime.database.table('financial_intents').put(incomplete);
      result = await scanCashMovementPreflight({ actorHandle: runtime.handle, cashSessionId: 'turn-a' });
      expect(result.ambiguous).toBe(true);
      await runtime.database.table('financial_intents').delete(incomplete.id);
    }
  });

  it('ignores a different coherent turn but protects a contradictory actor', async () => {
    const base = { ...makeRow('other-turn'), operationType: 'cash.movement', cashSessionId: 'turn-b', originTenantGeneration: 1, status: 'PENDING_RECEIPT' };
    await runtime.database.table('financial_intents').put(base);
    expect(await scanCashMovementPreflight({ actorHandle: runtime.handle, cashSessionId: 'turn-a' })).toMatchObject({ complete: true, ambiguous: false, blocking: [] });
    await runtime.database.table('financial_intents').put({ ...base, id: 'contradictory', idempotencyKey: 'contradictory-key', cashSessionId: 'turn-a', originActorKey: 'staff:b' });
    expect(await scanCashMovementPreflight({ actorHandle: runtime.handle, cashSessionId: 'turn-a' })).toMatchObject({ complete: true, ambiguous: true });
  });

  it('allows a resolved cash movement from an older tenant generation when durable scope matches', async () => {
    await runtime.database.table('financial_intents').put({
      ...makeRow('old-generation-completed'), operationType: 'cash.movement', cashSessionId: 'turn-a',
      originTenantGeneration: 0, status: 'COMPLETED', projectionStatus: 'APPLIED'
    });

    expect(await scanCashMovementPreflight({ actorHandle: runtime.handle, cashSessionId: 'turn-a' }))
      .toMatchObject({ complete: true, ambiguous: false, blocking: [] });
  });

  it.each([
    { id: 'old-generation-pending', status: 'PENDING_RECEIPT', projectionStatus: 'PENDING' },
    { id: 'old-generation-projection-failed', status: 'COMPLETED', projectionStatus: 'FAILED' }
  ])('keeps an unresolved older-generation cash movement protected ($id)', async ({ id, status, projectionStatus }) => {
    await runtime.database.table('financial_intents').put({
      ...makeRow(id), operationType: 'cash.movement', cashSessionId: 'turn-a',
      originTenantGeneration: 0, status, projectionStatus
    });

    const result = await scanCashMovementPreflight({ actorHandle: runtime.handle, cashSessionId: 'turn-a' });
    expect(result).toMatchObject({ complete: true, ambiguous: false });
    expect(result.blocking.map(row => row.intentId)).toContain(id);
  });

  it.each([
    'customer.payment', 'layaway.create', 'layaway.payment', 'layaway.cancel',
    'sale.layaway_complete', 'sale.split', 'cash.identity_adopt',
    'customer.allocation_refund', 'sale.credit_cancel_refunded'
  ])('does not classify completed canonical operation %s as a Caja blocker', async (operationType) => {
    await runtime.database.table('financial_intents').put({
      ...makeRow(`completed-${operationType}`), operationType, cashSessionId: 'turn-old',
      originTenantGeneration: 0, status: 'COMPLETED', projectionStatus: 'APPLIED'
    });

    expect(await scanCashMovementPreflight({ actorHandle: runtime.handle, cashSessionId: 'turn-a' }))
      .toMatchObject({ complete: true, ambiguous: false, blocking: [] });
  });

  it('ignores a completed customer payment from a prior turn on both preflight and retry', async () => {
    await runtime.database.table('financial_intents').put({
      ...makeRow('prior-turn-payment'), operationType: 'customer.payment', cashSessionId: 'turn-old',
      originTenantGeneration: 0, status: 'COMPLETED', projectionStatus: 'APPLIED'
    });

    const initial = await scanCashMovementPreflight({ actorHandle: runtime.handle, cashSessionId: 'turn-a' });
    const retry = await scanCashMovementPreflight({ actorHandle: runtime.handle, cashSessionId: 'turn-a' });
    expect(initial).toMatchObject({ complete: true, ambiguous: false, blocking: [] });
    expect(retry).toMatchObject({ complete: true, ambiguous: false, blocking: [] });
  });

  it.each(['constructor', 'toString', 'unknown.financial.operation', undefined])(
    'keeps a potentially related unknown operation type protected (%s)', async (operationType) => {
      const row = {
        ...makeRow(`unknown-type-${String(operationType)}`), cashSessionId: 'turn-a',
        originTenantGeneration: 0, status: 'PENDING_RECEIPT', projectionStatus: 'PENDING'
      };
      if (operationType === undefined) delete row.operationType;
      else row.operationType = operationType;
      await runtime.database.table('financial_intents').put(row);

      const result = await scanCashMovementPreflight({ actorHandle: runtime.handle, cashSessionId: 'turn-a' });
      expect(result).toMatchObject({ complete: true, ambiguous: true });
      expect(result.blocking).toEqual([]);
    }
  );

  it('rejects a cursor failure and an authority change during the cursor read', async () => {
    await runtime.database.table('financial_intents').put({ ...makeRow('candidate'), operationType: 'cash.movement', cashSessionId: 'turn-a', originTenantGeneration: 1 });
    runtime.handle.assertCurrent.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('ACTOR_CHANGED'); });
    await expect(scanCashMovementPreflight({ actorHandle: runtime.handle, cashSessionId: 'turn-a' })).rejects.toThrow('ACTOR_CHANGED');
    runtime.handle = makeHandle();
    const table = runtime.database.table('financial_intents');
    const spy = vi.spyOn(table, 'toCollection').mockImplementationOnce(() => ({ each: async () => { throw new Error('CURSOR_FAILED'); } }));
    await expect(scanCashMovementPreflight({ actorHandle: runtime.handle, cashSessionId: 'turn-a' })).rejects.toThrow('CURSOR_FAILED');
    spy.mockRestore();
  });
  it('keeps all pages and counts on one read-only snapshot during a concurrent status change and insert', async () => {
    await runtime.database.table('financial_intents').bulkAdd(
      Array.from({ length: 130 }, (_, index) => makeRow(`row-${String(index).padStart(4, '0')}`, 'COMPLETED'))
    );
    await runtime.database.table('financial_intents').update('row-0100', { receiptDiscrepancy: 'FINANCIAL_RECEIPT_MISMATCH' });

    let writerStarted = false;
    runtime.afterPage = async () => {
      if (writerStarted) return;
      writerStarted = true;
      const insideReadTransaction = Boolean(Dexie.currentTransaction);
      runtime.transactionWasActive = insideReadTransaction;
      const write = Dexie.ignoreTransaction(() => runtime.database.transaction('rw', 'financial_intents', async () => {
        await runtime.database.table('financial_intents').update('row-0000', { status: 'PENDING_RECEIPT' });
        await runtime.database.table('financial_intents').put(makeRow('z-late'));
      }));
      runtime.writerPromise = write;
      if (!insideReadTransaction) await write;
    };

    const snapshot = await getFinancialDiagnosticSnapshot({ scope: 'all', limit: 500, actorHandle: runtime.handle });
    await runtime.writerPromise;

    const ids = snapshot.diagnostics.map((item) => item.intentId);
    expect(writerStarted).toBe(true);
    expect(runtime.transactionWasActive).toBe(true);
    expect(snapshot.summary).toMatchObject({ visible: 130, receiptDiscrepancy: 1, countsExact: true, coverage: { complete: true } });
    expect(snapshot.diagnostics).toHaveLength(100);
    expect(new Set(ids).size).toBe(100);
    expect(ids).toContain('row-0100');
    expect(ids).not.toContain('z-late');
    expect(await runtime.database.table('financial_intents').get('row-0000')).toMatchObject({ status: 'PENDING_RECEIPT' });
    expect(await runtime.database.table('financial_intents').get('z-late')).toMatchObject({ status: 'COMPLETED' });
  });
});
