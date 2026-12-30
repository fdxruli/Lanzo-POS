import { beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  rows: [], calls: [], writes: 0, handle: null, failAtOffset: null,
  transactionCalls: [], transactionDepth: 0
}));

const makeHandle = (actorKey = 'admin:a', tenant = 'tenant-a', deviceRef = 'device-a') => ({
  actorKey, actorType: actorKey.split(':')[0], actorId: actorKey.split(':')[1], deviceRef,
  tenant: { opaqueId: tenant, databaseName: `LanzoDB_t_${tenant}`, generation: 1 },
  assertCurrent: vi.fn()
});

vi.mock('../../db/dexie', () => ({
  STORES: { FINANCIAL_INTENTS: 'financial_intents' },
  db: {
    transaction: async (mode, table, callback) => {
      runtime.transactionCalls.push({ mode, table });
      runtime.transactionDepth += 1;
      try {
        return await callback();
      } finally {
        runtime.transactionDepth -= 1;
      }
    },
    table: () => ({
      where(index) {
        return {
          equals(value) {
            const pageAt = (offset) => ({
              limit(limit) {
                runtime.calls.push({ index, value, offset, limit });
                return { toArray: async () => {
                  if (runtime.failAtOffset?.status === (Array.isArray(value) ? value[1] : value)
                    && runtime.failAtOffset?.offset === offset) throw new Error('SYNTHETIC_PAGE_FAILURE');
                  return structuredClone(runtime.rows.filter((row) => (
                    index === 'status' ? row.status === value : row.originActorKey === value[0] && row.status === value[1]
                  )).slice(offset, offset + limit));
                } };
              }
            });
            return {
              offset: pageAt,
              limit: (limit) => pageAt(0).limit(limit)
            };
          }
        };
      },
      get: async (id) => structuredClone(runtime.rows.find((row) => row.id === id) || null)
    })
  }
}));
vi.mock('../../auth/actorRuntimeController', () => ({ actorRuntimeController: { capture: () => runtime.handle } }));
vi.mock('../financialIntentLedger', () => ({
  assertFinancialIntentRecoveryAuthority(row, handle) {
    handle.assertCurrent();
    if (row.originActorKey !== handle.actorKey || row.originActorType !== handle.actorType || row.originActorId !== handle.actorId || row.originTenantOpaqueId !== handle.tenant.opaqueId || row.originTenantDatabaseName !== handle.tenant.databaseName || (row.originDeviceRef && row.originDeviceRef !== handle.deviceRef)) throw new Error('FINANCIAL_RECOVERY_ORIGIN_MISMATCH');
  }
}));

import {
  getFinancialDiagnosticSnapshot,
  getFinancialDiagnosticSummary,
  getFinancialIntentDiagnostic,
  listFinancialIntentDiagnostics
} from '../financialIntentObservability';
import { getFinancialIntentOperationalGuidance, toFinancialIntentDiagnostic } from '../financialIntentDiagnostics';

const row = (id, changes = {}) => ({
  id, ledgerVersion: 1, operationType: 'cash.open', idempotencyKey: `k-${id}-long-value`, requestHash: `h-${id}-long-value`, requestContractVersion: 1,
  status: 'PENDING_RECEIPT', projectionStatus: 'PENDING', dispatchAttemptCount: 1, recoveryAttemptCount: 0,
  originActorKey: 'admin:a', originActorType: 'admin', originActorId: 'a', originTenantOpaqueId: 'tenant-a', originTenantDatabaseName: 'LanzoDB_t_tenant-a', originDeviceRef: 'device-a',
  createdAt: '2026-08-22T19:00:00.000Z', updatedAt: '2026-08-22T19:10:00.000Z', requestPayload: { accessToken: 'forbidden' }, responsePayload: { private: 'forbidden' }, canonicalRequest: { raw: 'forbidden' },
  ...changes
});

beforeEach(() => {
  runtime.rows = []; runtime.calls = []; runtime.writes = 0; runtime.handle = makeHandle(); runtime.failAtOffset = null;
  runtime.transactionCalls = []; runtime.transactionDepth = 0;
});

describe('financial intent observability authority and bounded reads', () => {
  it('lets staff read only its own current-tenant safe summaries', async () => {
    runtime.handle = makeHandle('staff:a');
    runtime.rows = [
      row('own', { originActorKey: 'staff:a', originActorType: 'staff', originActorId: 'a' }),
      row('other', { originActorKey: 'staff:b', originActorType: 'staff', originActorId: 'b' })
    ];
    const diagnostics = await listFinancialIntentDiagnostics({ scope: 'all' });
    expect(diagnostics.map((item) => item.intentId)).toEqual(['own']);
    await expect(getFinancialIntentDiagnostic({ intentId: 'other' })).rejects.toThrow('FINANCIAL_OBSERVABILITY_ACTOR_MISMATCH');
  });

  it('lets an admin observe tenant-wide sanitized rows but never grants cross-actor actions', async () => {
    runtime.rows = [
      row('admin'),
      row('staff', { originActorKey: 'staff:b', originActorType: 'staff', originActorId: 'b' })
    ];
    const diagnostics = await listFinancialIntentDiagnostics({ scope: 'all' });
    const staff = diagnostics.find((item) => item.intentId === 'staff');
    expect(diagnostics).toHaveLength(2);
    expect(staff.allowedActions.refreshReceipt).toBe(false);
    expect(staff.allowedActions.retryProjection).toBe(false);
    expect(staff.allowedActions.requiresOriginActorLogin).toBe(true);
    expect(JSON.stringify(staff)).not.toContain('forbidden');
  });

  it('counts and filters only the accredited completed receipt discrepancy without adding financial actions', async () => {
    runtime.rows = [
      row('mismatch', { status: 'COMPLETED', projectionStatus: 'APPLIED', receiptDiscrepancy: 'FINANCIAL_RECEIPT_MISMATCH' }),
      row('mismatch-projection-pending', { status: 'COMPLETED', projectionStatus: 'PENDING', receiptDiscrepancy: 'FINANCIAL_RECEIPT_MISMATCH' }),
      row('healthy', { status: 'COMPLETED', projectionStatus: 'APPLIED' }),
      row('unknown', { status: 'COMPLETED', projectionStatus: 'APPLIED', receiptDiscrepancy: 'UNTRUSTED_CODE' })
    ];
    const attention = await listFinancialIntentDiagnostics({ scope: 'attention' });
    const summary = await getFinancialDiagnosticSummary();
    expect(attention.map(item => item.intentId)).toEqual(['mismatch-projection-pending', 'mismatch']);
    expect(attention[1]).toMatchObject({
      healthStatus: 'RECEIPT_DISCREPANCY',
      receiptDiscrepancy: true,
      allowedActions: { refreshReceipt: false, retryProjection: false }
    });
    expect(JSON.stringify(attention)).not.toContain('UNTRUSTED_CODE');
    expect(attention[0]).toMatchObject({
      healthStatus: 'PROJECTION_ATTENTION', receiptDiscrepancy: true,
      allowedActions: { refreshReceipt: false, retryProjection: true }
    });
    expect(summary).toMatchObject({ requiringAttention: 2, receiptDiscrepancy: 2 });
  });

  it('fails closed across physical tenants even if a malformed row exists in the current store', async () => {
    runtime.rows = [row('current'), row('foreign', { originTenantOpaqueId: 'tenant-b', originTenantDatabaseName: 'LanzoDB_t_tenant-b' })];
    expect((await listFinancialIntentDiagnostics({ scope: 'all' })).map((item) => item.intentId)).toEqual(['current']);
  });

  it('reads with bounded indexed queries and never writes or calls cloud APIs', async () => {
    runtime.rows = Array.from({ length: 360 }, (_, index) => row(`row-${index}`, { status: ['PREPARED', 'DISPATCHING', 'PENDING_RECEIPT', 'COMPLETED', 'CONFLICT', 'BLOCKED'][index % 6] }));
    const diagnostics = await listFinancialIntentDiagnostics({ scope: 'all', limit: 1000 });
    const summary = await getFinancialDiagnosticSummary({ limit: 50 });
    expect(diagnostics).toHaveLength(100);
    expect(summary.visible).toBe(360);
    expect(summary.countsExact).toBe(true);
    expect(runtime.calls.length).toBeGreaterThan(0);
    expect(runtime.calls.every((call) => call.limit <= 100)).toBe(true);
    expect(runtime.writes).toBe(0);
  });

  it('keeps terminal unsent aborts queryable for audit without offering receipt refresh', async () => {
    runtime.rows = [row('aborted', { status: 'ABORTED', dispatchAttemptCount: 0 })];
    const diagnostics = await listFinancialIntentDiagnostics({ scope: 'all' });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      financialStatus: 'ABORTED',
      healthStatus: 'HEALTHY',
      allowedActions: { refreshReceipt: false }
    });
  });

  it('shows active leases without enabling competing action and does not mutate expired leases while reading', async () => {
    runtime.rows = [
      row('active', { recoveryLeaseId: 'lease-a', recoveryLeaseUntil: new Date(Date.now() + 60000).toISOString() }),
      row('expired', { recoveryLeaseId: 'lease-b', recoveryLeaseUntil: new Date(Date.now() - 60000).toISOString() })
    ];
    const diagnostics = await listFinancialIntentDiagnostics({ scope: 'all' });
    expect(diagnostics.find((item) => item.intentId === 'active')).toMatchObject({ recoveryLeaseState: 'ACTIVE', allowedActions: { refreshReceipt: false } });
    expect(diagnostics.find((item) => item.intentId === 'expired').recoveryLeaseState).toBe('EXPIRED');
    expect(runtime.writes).toBe(0);
  });

  it('finds a receipt discrepancy beyond the first completed page before applying the 50-row display limit', async () => {
    runtime.rows = [
      ...Array.from({ length: 130 }, (_, index) => row(`completed-${index}`, {
        status: 'COMPLETED', projectionStatus: 'APPLIED'
      })),
      row('late-discrepancy', {
        status: 'COMPLETED', projectionStatus: 'APPLIED', receiptDiscrepancy: 'FINANCIAL_RECEIPT_MISMATCH'
      })
    ];

    const result = await getFinancialDiagnosticSnapshot({ scope: 'discrepancy', limit: 50 });

    expect(result.diagnostics.map(item => item.intentId)).toEqual(['late-discrepancy']);
    expect(result.summary).toMatchObject({ receiptDiscrepancy: 1, coverage: { complete: true } });
    expect(runtime.transactionCalls).toHaveLength(1);
    expect(runtime.transactionCalls[0]).toMatchObject({ mode: 'r' });
    expect(runtime.transactionCalls[0].table).toHaveProperty('where');
    expect(runtime.calls.some(call => call.index === 'status' && call.value === 'COMPLETED' && call.offset === 100)).toBe(true);
    expect(runtime.writes).toBe(0);
  });

  it('marks a status partial when the bounded scan reaches its cap and the sentinel finds more rows', async () => {
    runtime.rows = Array.from({ length: 1001 }, (_, index) => row(`completed-${String(index).padStart(4, '0')}`, {
      status: 'COMPLETED', projectionStatus: 'APPLIED',
      ...(index === 1000 ? { receiptDiscrepancy: 'FINANCIAL_RECEIPT_MISMATCH' } : {})
    }));

    const result = await getFinancialDiagnosticSnapshot({ scope: 'discrepancy', limit: 50 });

    expect(result.diagnostics).toEqual([]);
    expect(result.summary).toMatchObject({
      receiptDiscrepancy: 0,
      countsExact: false,
      coverage: { complete: false, partialStatuses: ['COMPLETED'], failedStatuses: [] }
    });
    expect(runtime.calls.some(call => call.index === 'status' && call.value === 'COMPLETED' && call.offset === 1000 && call.limit === 1)).toBe(true);
    expect(runtime.writes).toBe(0);
  });

  it('applies the local-projection filter before its 50-row presentation limit', async () => {
    runtime.rows = [
      ...Array.from({ length: 110 }, (_, index) => row(`applied-${index}`, {
        status: 'COMPLETED', projectionStatus: 'APPLIED'
      })),
      ...Array.from({ length: 65 }, (_, index) => row(`failed-projection-${index}`, {
        status: 'COMPLETED', projectionStatus: 'FAILED'
      }))
    ];

    const result = await getFinancialDiagnosticSnapshot({ scope: 'projection', limit: 50 });

    expect(result.diagnostics).toHaveLength(50);
    expect(result.diagnostics.every(item => item.projectionStatus === 'FAILED')).toBe(true);
    expect(result.summary.projectionFailed).toBe(65);
    expect(result.summary.coverage.complete).toBe(true);
    expect(runtime.writes).toBe(0);
  });

  it('keeps discrepancy discovery scoped to Staff actor and owner tenant', async () => {
    runtime.handle = makeHandle('staff:a');
    runtime.rows = [
      ...Array.from({ length: 120 }, (_, index) => row(`staff-own-${index}`, {
        originActorKey: 'staff:a', originActorType: 'staff', originActorId: 'a',
        status: 'COMPLETED', projectionStatus: 'APPLIED'
      })),
      row('staff-own-discrepancy', {
        originActorKey: 'staff:a', originActorType: 'staff', originActorId: 'a',
        status: 'COMPLETED', projectionStatus: 'APPLIED', receiptDiscrepancy: 'FINANCIAL_RECEIPT_MISMATCH'
      }),
      row('staff-other-discrepancy', {
        originActorKey: 'staff:b', originActorType: 'staff', originActorId: 'b',
        status: 'COMPLETED', projectionStatus: 'APPLIED', receiptDiscrepancy: 'FINANCIAL_RECEIPT_MISMATCH'
      })
    ];
    const staff = await getFinancialDiagnosticSnapshot({ scope: 'discrepancy', limit: 50 });
    expect(staff.diagnostics.map(item => item.intentId)).toEqual(['staff-own-discrepancy']);

    runtime.handle = makeHandle();
    runtime.rows = [
      ...Array.from({ length: 120 }, (_, index) => row(`foreign-${index}`, {
        originTenantOpaqueId: 'tenant-b', originTenantDatabaseName: 'LanzoDB_t_tenant-b',
        status: 'COMPLETED', projectionStatus: 'APPLIED', receiptDiscrepancy: 'FINANCIAL_RECEIPT_MISMATCH'
      })),
      row('owner-tenant-discrepancy', {
        status: 'COMPLETED', projectionStatus: 'APPLIED', receiptDiscrepancy: 'FINANCIAL_RECEIPT_MISMATCH'
      })
    ];
    const owner = await getFinancialDiagnosticSnapshot({ scope: 'discrepancy', limit: 50 });
    expect(owner.diagnostics.map(item => item.intentId)).toEqual(['owner-tenant-discrepancy']);
    expect(runtime.writes).toBe(0);
  });

  it('uses operation wording for cash discrepancies and marks interrupted scans as partial', async () => {
    const cash = toFinancialIntentDiagnostic(row('cash-mismatch', {
      operationType: 'cash.movement', status: 'COMPLETED', projectionStatus: 'APPLIED',
      receiptDiscrepancy: 'FINANCIAL_RECEIPT_MISMATCH'
    }));
    expect(getFinancialIntentOperationalGuidance(cash)).toBe(
      'Operación confirmada. Se detectó una discrepancia en una verificación posterior. Requiere revisión.'
    );

    runtime.rows = [
      ...Array.from({ length: 120 }, (_, index) => row(`cash-history-${index}`, {
        status: 'COMPLETED', projectionStatus: 'APPLIED'
      })),
      row('unread-discrepancy', {
        status: 'COMPLETED', projectionStatus: 'APPLIED', receiptDiscrepancy: 'FINANCIAL_RECEIPT_MISMATCH'
      })
    ];
    runtime.failAtOffset = { status: 'COMPLETED', offset: 100 };

    const result = await getFinancialDiagnosticSnapshot({ scope: 'discrepancy', limit: 50 });

    expect(result.diagnostics).toEqual([]);
    expect(result.summary).toMatchObject({
      receiptDiscrepancy: 0,
      countsExact: false,
      coverage: { complete: false, partialStatuses: ['COMPLETED'], failedStatuses: ['COMPLETED'] }
    });
    expect(result.writes).toBeUndefined();
    expect(runtime.writes).toBe(0);
  });
});
