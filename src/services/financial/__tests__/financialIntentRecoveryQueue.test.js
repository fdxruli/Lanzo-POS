import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ database: null, handle: null }));

vi.mock('../../db/dexie', () => ({
  STORES: { FINANCIAL_INTENTS: 'financial_intents' },
  db: {
    table: name => runtime.database.table(name),
    transaction: (...args) => runtime.database.transaction(...args)
  }
}));
vi.mock('../../auth/actorRuntimeController', () => ({
  actorRuntimeController: { capture: () => runtime.handle, subscribe: () => () => {}, getState: () => ({ status: 'granted' }) }
}));

import { listFinancialIntentsForRecovery } from '../financialIntentLedger';

let databaseName;
const makeHandle = () => {
  let checks = 0;
  let staleAt = Infinity;
  return {
    actorKey: 'staff:queue-a',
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
    const next = await listFinancialIntentsForRecovery({ actorHandle: runtime.handle, limit: 25 });
    expect(next.map(row => row.id)).toEqual(rows.slice(25, 50).map(row => row.id));
    expect(next).toHaveLength(25);
  });

  it('rejects a partially scanned queue after authority changes during its cursor', async () => {
    await runtime.database.table('financial_intents').bulkAdd(Array.from({ length: 500 }, (_, index) => ({
      id: `pending-${index}`, originActorKey: 'staff:queue-a', status: 'PENDING_RECEIPT',
      createdAt: new Date(index).toISOString()
    })));
    runtime.handle.makeStaleAt(3);
    await expect(listFinancialIntentsForRecovery({ actorHandle: runtime.handle, limit: 25 }))
      .rejects.toMatchObject({ code: 'ACTOR_CONTEXT_STALE' });
  });
});
