import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  appState: { licenseDetails: { license_key: 'license-a' } },
  actorHandle: null,
  getStableDeviceId: vi.fn(),
  enqueueOperation: vi.fn(),
  listOperationsForEntity: vi.fn(),
  claimPendingOperation: vi.fn(),
  getOperation: vi.fn(),
  markProcessing: vi.fn(),
  completeShadowClaim: vi.fn(),
  markFailed: vi.fn(),
  markConflict: vi.fn(),
  mapShadowPayload: vi.fn(),
  upsertSaleShadow: vi.fn(),
  markShadowPending: vi.fn(),
  markShadowFailed: vi.fn(),
  markShadowSynced: vi.fn(),
  applyCloudSalesPayload: vi.fn(),
  getSaleById: vi.fn(),
  getPendingShadowSales: vi.fn(),
  operation: null,
  currentSale: null
}));

vi.mock('../../Logger', () => ({ default: { warn: vi.fn(), log: vi.fn() } }));
vi.mock('../../supabase', () => ({ getStableDeviceId: mocks.getStableDeviceId }));
vi.mock('../../auth/actorRuntimeController', () => ({
  actorRuntimeController: { capture: () => mocks.actorHandle }
}));
vi.mock('../../../store/useAppStore', () => ({ useAppStore: { getState: () => mocks.appState } }));
vi.mock('../../sync/syncOutboxService', () => ({
  syncOutboxService: {
    enqueueOperation: mocks.enqueueOperation,
    listOperationsForEntity: mocks.listOperationsForEntity,
    claimPendingOperation: mocks.claimPendingOperation,
    getOperation: mocks.getOperation,
    markProcessing: mocks.markProcessing,
    markFailed: mocks.markFailed,
    markConflict: mocks.markConflict
  }
}));
vi.mock('../../sync/syncConstants', () => ({
  getLicenseKeyFromDetails: () => 'license-a',
  isCloudSalesBaseSyncEnabled: () => true,
  OUTBOX_STATUS: {
    PENDING: 'pending', PROCESSING: 'processing', SYNCED: 'synced',
    FAILED: 'failed', CONFLICT: 'conflict', UPDATE_REQUIRED: 'update_required'
  },
  SYNC_ENTITY_TYPES: { SALE: 'sale' },
  SYNC_OPERATIONS: { UPSERT_SHADOW: 'upsert_shadow' }
}));
vi.mock('../salesCloudMapper', () => ({ localSaleToCloudShadowPayload: mocks.mapShadowPayload }));
vi.mock('../salesCloudRepository', () => ({ salesCloudRepository: { upsertSaleShadow: mocks.upsertSaleShadow } }));
vi.mock('../salesCloudLocalRepository', () => ({
  salesCloudLocalRepository: {
    markShadowPending: mocks.markShadowPending,
    markShadowFailed: mocks.markShadowFailed,
    markShadowSynced: mocks.markShadowSynced,
    applyCloudSalesPayload: mocks.applyCloudSalesPayload,
    completeShadowClaim: mocks.completeShadowClaim,
    getSaleById: mocks.getSaleById,
    getPendingShadowSales: mocks.getPendingShadowSales
  }
}));

import { salesCloudShadowService } from '../salesCloudShadowService';

const sale = (overrides = {}) => ({
  id: 'sale-a', status: 'closed', timestamp: '2026-11-28T15:00:00.000Z',
  total: 100, items: [{ id: 'line-original', productId: 'product-a', quantity: 1 }],
  ...overrides
});

const setOperation = (payload, status = 'pending') => {
  mocks.operation = {
    id: 'shadow-key-a', idempotencyKey: 'shadow-key-a', licenseKey: 'license-a',
    entityType: 'sale', operation: 'upsert_shadow', entityId: 'sale-a',
    payload, status, result: null,
    actorOwnershipStatus: 'bound', originActorKey: 'admin:actor-a', originActorType: 'admin',
    originActorId: 'actor-a', originActorGeneration: 1
  };
  mocks.enqueueOperation.mockImplementation(async () => mocks.operation);
  mocks.listOperationsForEntity.mockImplementation(async () => [mocks.operation]);
  mocks.claimPendingOperation.mockImplementation(async operation => {
    if (operation.status !== 'pending') return null;
    mocks.operation.status = 'processing';
    return { ...mocks.operation };
  });
  mocks.getOperation.mockImplementation(async () => mocks.operation);
  mocks.markProcessing.mockImplementation(async () => { mocks.operation.status = 'processing'; });
  mocks.markFailed.mockImplementation(async () => { mocks.operation.status = 'pending'; });
  mocks.completeShadowClaim.mockImplementation(async (_operation, result) => {
    mocks.operation.status = 'synced';
    mocks.operation.result = result;
    return true;
  });
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.operation = null;
  mocks.currentSale = sale();
  mocks.actorHandle = {
    actorKey: 'admin:actor-a', actorType: 'admin', actorId: 'actor-a', generation: 1, deviceRef: 'device-a',
    assertCurrent: vi.fn()
  };
  mocks.appState = { licenseDetails: { license_key: 'license-a' } };
  mocks.getStableDeviceId.mockResolvedValue('device-a');
  mocks.markShadowPending.mockResolvedValue(null);
  mocks.markShadowFailed.mockResolvedValue(null);
  mocks.markShadowSynced.mockResolvedValue(null);
  mocks.applyCloudSalesPayload.mockResolvedValue(null);
  mocks.getSaleById.mockImplementation(async () => mocks.currentSale);
  mocks.markConflict.mockImplementation(async () => {
    if (mocks.operation) mocks.operation.status = 'conflict';
  });
});

describe('immutable Shadow messages', () => {
  it('persists the first payload before dispatch and reuses it after a lost response', async () => {
    const original = {
      sale: { id: 'sale-a', status: 'closed', total: 100, origin_actor_key: 'admin:actor-a', metadata: { originDeviceRef: 'device-a' } },
      items: [{ id: 'line-original', quantity: 1 }],
      payments: [{ id: 'payment-original', amount: 100 }],
      idempotencyKey: 'shadow-key-a'
    };
    const local = sale();
    mocks.mapShadowPayload.mockReturnValue(original);
    setOperation(original);
    mocks.upsertSaleShadow
      .mockRejectedValueOnce(new Error('response lost after server commit'))
      .mockResolvedValueOnce({ success: true, idempotency_key: 'shadow-key-a', sale: { id: 'sale-a', status: 'closed', source_mode: 'shadow' } });
    mocks.getPendingShadowSales.mockResolvedValue([local]);

    const first = await salesCloudShadowService.syncSaleShadowAfterLocalCommit(local);
    expect(first.pending).toBe(true);
    expect(mocks.enqueueOperation).toHaveBeenCalledOnce();
    expect(mocks.enqueueOperation.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.upsertSaleShadow.mock.invocationCallOrder[0]);

    local.total = 200;
    local.items = [{ id: 'line-edited', quantity: 2 }];
    const retry = await salesCloudShadowService.retryPendingShadowSales();

    expect(retry).toMatchObject({ synced: 1, failed: 0, blocked: 0 });
    expect(mocks.mapShadowPayload).toHaveBeenCalledOnce();
    expect(mocks.upsertSaleShadow).toHaveBeenCalledTimes(2);
    expect(mocks.upsertSaleShadow.mock.calls[0][0]).toMatchObject(original);
    expect(mocks.upsertSaleShadow.mock.calls[1][0]).toMatchObject(original);
    expect(mocks.completeShadowClaim).toHaveBeenCalledOnce();
  });

  it('holds a legacy pending Shadow sale when no immutable request is available', async () => {
    mocks.getPendingShadowSales.mockResolvedValue([sale()]);
    mocks.listOperationsForEntity.mockResolvedValue([]);

    const result = await salesCloudShadowService.retryPendingShadowSales();

    expect(result).toMatchObject({ synced: 0, blocked: 1 });
    expect(mocks.mapShadowPayload).not.toHaveBeenCalled();
    expect(mocks.upsertSaleShadow).not.toHaveBeenCalled();
  });

  it('holds a durable message whose origin actor cannot be proven', async () => {
    const original = {
      sale: { id: 'sale-a', status: 'closed', total: 100, origin_actor_key: 'admin:actor-a', metadata: { originDeviceRef: 'device-a' } },
      items: [{ id: 'line-original', quantity: 1 }],
      payments: [{ id: 'payment-original', amount: 100 }],
      idempotencyKey: 'shadow-key-a'
    };
    setOperation(original);
    mocks.operation.actorOwnershipStatus = 'legacy_unresolved';
    mocks.operation.originActorKey = null;
    mocks.mapShadowPayload.mockReturnValue(original);

    const result = await salesCloudShadowService.syncSaleShadowAfterLocalCommit(sale(), { retry: true, outboxOperation: mocks.operation });

    expect(result).toMatchObject({ blocked: true, reason: 'SHADOW_ORIGIN_ACTOR_REQUIRES_RECONCILIATION' });
    expect(mocks.upsertSaleShadow).not.toHaveBeenCalled();
  });

  it('holds an immutable message when the original device does not match', async () => {
    const original = {
      sale: { id: 'sale-a', status: 'closed', total: 100, origin_actor_key: 'admin:actor-a', metadata: { originDeviceRef: 'device-a' } },
      items: [{ id: 'line-original', quantity: 1 }],
      payments: [{ id: 'payment-original', amount: 100 }],
      idempotencyKey: 'shadow-key-a'
    };
    setOperation(original);
    mocks.mapShadowPayload.mockReturnValue(original);
    mocks.actorHandle.deviceRef = 'device-b';

    const result = await salesCloudShadowService.syncSaleShadowAfterLocalCommit(sale(), {
      retry: true, outboxOperation: mocks.operation
    });

    expect(result).toMatchObject({ blocked: true, reason: 'SHADOW_ORIGIN_DEVICE_REQUIRES_RECONCILIATION' });
    expect(mocks.upsertSaleShadow).not.toHaveBeenCalled();
  });

  it('does not assign the current actor to a legacy sale without durable origin identity', async () => {
    const payload = {
      sale: { id: 'sale-a', status: 'closed', total: 100, metadata: { originDeviceRef: 'device-a' } },
      items: [{ id: 'line-original', quantity: 1 }],
      payments: [{ id: 'payment-original', amount: 100 }],
      idempotencyKey: 'shadow-key-a'
    };
    mocks.mapShadowPayload.mockReturnValue(payload);
    mocks.enqueueOperation.mockImplementation(async ({ payload: savedPayload }) => {
      setOperation(savedPayload);
      mocks.operation.actorOwnershipStatus = 'legacy_unresolved';
      mocks.operation.originActorKey = null;
      return mocks.operation;
    });

    const result = await salesCloudShadowService.syncSaleShadowAfterLocalCommit(sale());

    expect(mocks.enqueueOperation).toHaveBeenCalledWith(expect.objectContaining({ originActor: null }));
    expect(result).toMatchObject({ blocked: true, reason: 'SHADOW_ORIGIN_ACTOR_REQUIRES_RECONCILIATION' });
    expect(mocks.upsertSaleShadow).not.toHaveBeenCalled();
  });

  it('does not race an operation already claimed by the shared outbox drain', async () => {
    const original = {
      sale: { id: 'sale-a', status: 'closed', total: 100, origin_actor_key: 'admin:actor-a', metadata: { originDeviceRef: 'device-a' } },
      items: [{ id: 'line-original', quantity: 1 }],
      payments: [{ id: 'payment-original', amount: 100 }],
      idempotencyKey: 'shadow-key-a'
    };
    setOperation(original, 'processing');
    mocks.mapShadowPayload.mockReturnValue(original);

    const result = await salesCloudShadowService.syncSaleShadowAfterLocalCommit(sale());

    expect(result).toMatchObject({ pending: true, reason: 'shadow_dispatch_in_progress' });
    expect(mocks.upsertSaleShadow).not.toHaveBeenCalled();
    expect(mocks.claimPendingOperation).not.toHaveBeenCalled();
  });

  it('blocks a changed payload under an existing idempotency key', async () => {
    const stored = {
      sale: { id: 'sale-a', status: 'closed', total: 100, origin_actor_key: 'admin:actor-a', metadata: { originDeviceRef: 'device-a' } },
      items: [{ id: 'line-original', quantity: 1 }],
      payments: [{ id: 'payment-original', amount: 100 }],
      idempotencyKey: 'shadow-key-a'
    };
    setOperation(stored);
    mocks.mapShadowPayload.mockReturnValue({
      ...stored,
      sale: { ...stored.sale, total: 200 }
    });

    const result = await salesCloudShadowService.syncSaleShadowAfterLocalCommit(sale({ total: 200 }));

    expect(result).toMatchObject({ success: false, pending: true, blocked: true, reason: 'SHADOW_IDEMPOTENCY_PAYLOAD_CONFLICT' });
    expect(mocks.markConflict).toHaveBeenCalledOnce();
    expect(mocks.upsertSaleShadow).not.toHaveBeenCalled();
  });

  it('does not replay a completed message over a different payload under the same key', async () => {
    const stored = {
      sale: { id: 'sale-a', status: 'closed', total: 100, origin_actor_key: 'admin:actor-a', metadata: { originDeviceRef: 'device-a' } },
      items: [{ id: 'line-original', quantity: 1 }],
      payments: [{ id: 'payment-original', amount: 100 }],
      idempotencyKey: 'shadow-key-a'
    };
    setOperation(stored, 'synced');
    mocks.operation.result = { success: true, sale: stored.sale };
    mocks.mapShadowPayload.mockReturnValue({
      ...stored,
      sale: { ...stored.sale, total: 200 }
    });

    const result = await salesCloudShadowService.syncSaleShadowAfterLocalCommit(sale({ total: 200 }));

    expect(result).toMatchObject({ blocked: true, reason: 'SHADOW_IDEMPOTENCY_PAYLOAD_CONFLICT' });
    expect(mocks.applyCloudSalesPayload).not.toHaveBeenCalled();
    expect(mocks.upsertSaleShadow).not.toHaveBeenCalled();
    expect(mocks.markConflict).not.toHaveBeenCalled();
  });

  it('turns a remote idempotency hash conflict into a held conflict, not a retry', async () => {
    const original = {
      sale: { id: 'sale-a', status: 'closed', total: 100, origin_actor_key: 'admin:actor-a', metadata: { originDeviceRef: 'device-a' } },
      items: [{ id: 'line-original', quantity: 1 }],
      payments: [{ id: 'payment-original', amount: 100 }],
      idempotencyKey: 'shadow-key-a'
    };
    setOperation(original);
    mocks.mapShadowPayload.mockReturnValue(original);
    const conflict = new Error('IDEMPOTENCY_CONFLICT');
    conflict.code = 'IDEMPOTENCY_CONFLICT';
    mocks.upsertSaleShadow.mockRejectedValue(conflict);

    const result = await salesCloudShadowService.syncSaleShadowAfterLocalCommit(sale());

    expect(result).toMatchObject({ success: false, pending: true, blocked: true, reason: 'SHADOW_REMOTE_IDEMPOTENCY_CONFLICT' });
    expect(mocks.markConflict).toHaveBeenCalledOnce();
    expect(mocks.markFailed).not.toHaveBeenCalled();
  });

  it('holds a Local Shadow message for review when the server protects its ecommerce order', async () => {
    const original = {
      sale: {
        id: 'sale-a', status: 'closed', total: 100, origin_actor_key: 'admin:actor-a',
        ecommerce_order_id: 'order-a', metadata: { originDeviceRef: 'device-a', ecommerceOrderId: 'order-a' }
      },
      items: [{ id: 'line-original', quantity: 1 }],
      payments: [{ id: 'payment-original', amount: 100 }],
      idempotencyKey: 'shadow-key-a'
    };
    setOperation(original);
    mocks.mapShadowPayload.mockReturnValue(original);
    mocks.upsertSaleShadow.mockRejectedValue(Object.assign(
      new Error('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED'),
      { code: 'P0001', details: 'POS_ECOM_FINANCIAL_REVIEW_PROTECTED_V1' }
    ));

    const result = await salesCloudShadowService.syncSaleShadowAfterLocalCommit(sale());

    expect(result).toMatchObject({
      success: false, pending: true, blocked: true, reason: 'SHADOW_ECOMMERCE_REVIEW_REQUIRED'
    });
    expect(mocks.markConflict).toHaveBeenCalledWith('shadow-key-a', expect.objectContaining({
      code: 'SHADOW_ECOMMERCE_REVIEW_REQUIRED', serverCode: 'P0001'
    }), expect.objectContaining({ licenseKey: 'license-a' }));
    expect(mocks.markFailed).not.toHaveBeenCalled();
    expect(mocks.completeShadowClaim).not.toHaveBeenCalled();
  });

  it('does not send an old pending sale snapshot after a local cancellation', async () => {
    const original = {
      sale: { id: 'sale-a', status: 'closed', total: 100, origin_actor_key: 'admin:actor-a', metadata: { originDeviceRef: 'device-a' } },
      items: [{ id: 'line-original', quantity: 1 }],
      payments: [{ id: 'payment-original', amount: 100 }],
      idempotencyKey: 'shadow-key-a'
    };
    setOperation(original);
    mocks.getPendingShadowSales.mockResolvedValue([sale({ status: 'cancelled' })]);

    const result = await salesCloudShadowService.retryPendingShadowSales();

    expect(result).toMatchObject({ synced: 0, blocked: 1 });
    expect(mocks.markConflict).toHaveBeenCalledOnce();
    expect(mocks.upsertSaleShadow).not.toHaveBeenCalled();
  });

  it('does not bypass the outbox retry limit for a failed message', async () => {
    const original = {
      sale: { id: 'sale-a', status: 'closed', total: 100, origin_actor_key: 'admin:actor-a', metadata: { originDeviceRef: 'device-a' } },
      items: [{ id: 'line-original', quantity: 1 }],
      payments: [{ id: 'payment-original', amount: 100 }],
      idempotencyKey: 'shadow-key-a'
    };
    setOperation(original, 'failed');
    mocks.getPendingShadowSales.mockResolvedValue([sale()]);

    const result = await salesCloudShadowService.retryPendingShadowSales();

    expect(result).toMatchObject({ synced: 0, blocked: 1 });
    expect(mocks.upsertSaleShadow).not.toHaveBeenCalled();
  });
});
