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
vi.mock('../../auth/actorRuntimeController', () => ({ actorRuntimeController: { capture: () => runtime.handle } }));
vi.mock('../financialIntentLedger', () => ({
  assertFinancialIntentRecoveryAuthority(row, handle) {
    handle.assertCurrent();
    if (row.originActorKey !== handle.actorKey || row.originTenantOpaqueId !== handle.tenant.opaqueId || row.originTenantDatabaseName !== handle.tenant.databaseName) {
      throw new Error('FINANCIAL_RECOVERY_ORIGIN_MISMATCH');
    }
  }
}));

import { getFinancialDiagnosticSnapshot } from '../financialIntentObservability';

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
