const runtime = vi.hoisted(() => ({
  handle: null,
  list: vi.fn(),
  recover: vi.fn()
}));

vi.mock('../../auth/actorRuntimeController', () => ({
  ACTOR_RUNTIME_STATUS: { GRANTED: 'granted' },
  actorRuntimeController: {
    capture: () => runtime.handle,
    subscribe: () => () => {},
    getState: () => ({ status: 'granted' })
  }
}));
vi.mock('../../cash/cashActor', () => ({ getCashMode: () => ({ cloudEnabled: true, licenseKey: 'fixture-license' }) }));
vi.mock('../../cash/cashRepository', () => ({}));
vi.mock('../../salesCloud/salesCloudCashierService', () => ({}));
vi.mock('../financialCancellationProjection', () => ({}));
vi.mock('../financialIntentLedger', () => ({ listFinancialIntentsForRecovery: (...args) => runtime.list(...args) }));
vi.mock('../financialIntentRecovery', () => ({ recoverFinancialIntent: (...args) => runtime.recover(...args) }));
vi.mock('../checkoutAttemptRecovery', () => ({
  CHECKOUT_PROJECTION_APPLIED_EVENT: 'checkout-projection-applied',
  isCheckoutSaleIntent: row => String(row?.operationType || '').startsWith('sale.')
}));
vi.mock('../financialProjectionRegistry', () => ({ applyFinancialProjection: vi.fn() }));

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { recoverCurrentFinancialIntents, recoverFinancialIntentCoordinated } from '../financialIntentRecoveryCoordinator';

const makeHandle = ({ actorKey = 'staff:coordinator', sessionId = 'session-a', generation = 1 } = {}) => ({
  actorKey, actorType: 'staff', actorId: actorKey.split(':')[1], sessionId, generation, deviceRef: 'device-a',
  tenant: { opaqueId: 'tenant-a', databaseName: 'LanzoDB_t_tenant-a', generation: 1 },
  assertCurrent: vi.fn()
});

beforeEach(() => {
  runtime.handle = makeHandle();
  runtime.list.mockReset();
  runtime.recover.mockReset();
});

describe('coordinated passive financial recovery', () => {
  it('shares one in-flight receipt recovery for the same durable intent and authority context', async () => {
    let resolve;
    runtime.recover.mockImplementation(() => new Promise(done => { resolve = done; }));
    const options = { intentId: 'intent-a', licenseKey: 'fixture-license', actorHandle: runtime.handle };
    const first = recoverFinancialIntentCoordinated(options);
    const second = recoverFinancialIntentCoordinated(options);
    await Promise.resolve();
    expect(runtime.recover).toHaveBeenCalledTimes(1);
    resolve({ outcome: 'receipt_processing' });
    await expect(Promise.all([first, second])).resolves.toEqual([
      { outcome: 'receipt_processing' }, { outcome: 'receipt_processing' }
    ]);
  });

  it('continues past one read/recovery error so another pending intent can make progress', async () => {
    runtime.list.mockResolvedValue([
      { id: 'intent-bad', operationType: 'sale.cashier' },
      { id: 'intent-next', operationType: 'sale.cashier' },
      { id: 'intent-projection', operationType: 'sale.cashier', requestPayload: { sale: { local_sale_id: 'sale-a' } } }
    ]);
    runtime.recover
      .mockRejectedValueOnce(Object.assign(new Error('temporary read failure'), { code: 'LOCAL_READ_FAILED' }))
      .mockResolvedValueOnce({ outcome: 'receipt_processing' })
      .mockResolvedValueOnce({ outcome: 'projection_applied' });

    const result = await recoverCurrentFinancialIntents({ reason: 'pos-restore', limit: 25 });
    expect(runtime.recover).toHaveBeenCalledTimes(3);
    expect(result.results.map(row => row.outcome)).toEqual(['recovery_error', 'receipt_processing', 'projection_applied']);
    expect(result.results[0]).toMatchObject({ intentId: 'intent-bad', code: 'LOCAL_READ_FAILED' });
  });
});
