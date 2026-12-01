import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  registerEntitySyncHandler: vi.fn(),
  getSaleById: vi.fn(),
  completeShadowClaim: vi.fn(),
  markConflict: vi.fn(),
  upsertSaleShadow: vi.fn()
}));

vi.mock('../../Logger', () => ({ default: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../../store/useAppStore', () => ({ useAppStore: { getState: () => ({ licenseDetails: { license_key: 'license-a' } }) } }));
vi.mock('../../sync/posSyncOrchestrator', () => ({
  posSyncOrchestrator: { registerEntitySyncHandler: mocks.registerEntitySyncHandler }
}));
vi.mock('../../sync/syncOutboxService', () => ({ syncOutboxService: { markConflict: mocks.markConflict } }));
vi.mock('../../sync/syncMetaService', () => ({ syncMetaService: {} }));
vi.mock('../../sync/syncConstants', () => ({
  getLicenseKeyFromDetails: () => 'license-a',
  isCloudSalesBaseSyncEnabled: () => true,
  shouldDeferPosBootstrapStartHook: () => false,
  SYNC_ENTITY_TYPES: { SALE: 'sale', SALE_ITEM: 'sale_item', SALE_PAYMENT: 'sale_payment', SALE_CANCELLATION: 'sale_cancellation' },
  SYNC_LIMITS: {},
  SYNC_OPERATIONS: { UPSERT_SHADOW: 'upsert_shadow', CANCEL_SHADOW: 'cancel_shadow' }
}));
vi.mock('../salesCloudRepository', () => ({ salesCloudRepository: { upsertSaleShadow: mocks.upsertSaleShadow } }));
vi.mock('../salesCloudLocalRepository', () => ({
  salesCloudLocalRepository: {
    getSaleById: mocks.getSaleById,
    completeShadowClaim: mocks.completeShadowClaim
  }
}));
vi.mock('../../tenant/localTenantGuard', () => ({ isLocalTenantAccessError: () => false }));
vi.mock('../../sync/actorPermission', () => ({ hasCurrentActorPermission: () => true }));
vi.mock('../../auth/actorRuntimeController', () => ({
  actorRuntimeController: {
    getState: () => ({ permissions: ['*'], actorType: 'admin' }),
    subscribe: () => () => {},
    capture: () => ({ actorKey: 'admin:actor-a', assertCurrent: vi.fn() })
  }
}));
vi.mock('../../sync/durableSnapshotService', () => ({
  durableSnapshotService: { completeRecovery: vi.fn(), runConsistentSnapshot: vi.fn() },
  buildSnapshotContextId: vi.fn()
}));
vi.mock('../../sync/cloudSyncProtocolV2', () => ({ requireCloudSnapshotContract: vi.fn() }));

import { salesCloudSyncHandler } from '../salesCloudSyncHandler';

const payload = {
  sale: { id: 'sale-a', status: 'closed', total: 100, origin_actor_key: 'admin:actor-a', metadata: { originDeviceRef: 'device-a' } },
  items: [{ id: 'sale-a:item:line-a:1', quantity: 1 }],
  payments: [{ id: 'payment-a', amount: 100 }],
  idempotencyKey: 'shadow-key-a'
};

const operation = (changes = {}) => ({
  id: 'shadow-key-a',
  idempotencyKey: 'shadow-key-a',
  licenseKey: 'license-a',
  entityType: 'sale',
  entityId: 'sale-a',
  claimToken: 'claim-a',
  actorOwnershipStatus: 'bound',
  originActorKey: 'admin:actor-a',
  operation: 'upsert_shadow',
  payload,
  ...changes
});

const actorHandle = { actorKey: 'admin:actor-a', deviceRef: 'device-a', assertCurrent: vi.fn() };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSaleById.mockResolvedValue({ id: 'sale-a', status: 'closed' });
  mocks.upsertSaleShadow.mockResolvedValue({ success: true, idempotency_key: 'shadow-key-a', sale: { id: 'sale-a', status: 'closed', source_mode: 'shadow' } });
  mocks.completeShadowClaim.mockResolvedValue(true);
  mocks.markConflict.mockResolvedValue(null);
});

describe('salesCloudSyncHandler Shadow dispatch', () => {
  it('sends only the immutable outbox payload and its original idempotency key', async () => {
    const response = await salesCloudSyncHandler.pushOperation(operation(), { actorHandle });

    expect(response).toMatchObject({ success: true });
    expect(mocks.upsertSaleShadow).toHaveBeenCalledWith({
      licenseKey: 'license-a',
      sale: payload.sale,
      items: payload.items,
      payments: payload.payments,
      idempotencyKey: 'shadow-key-a',
      actorHandle
    });
    expect(mocks.completeShadowClaim).toHaveBeenCalledWith(operation(), response, { actorHandle, permission: 'pos' });
  });

  it('holds a changed local sale state for reconciliation before remote dispatch', async () => {
    mocks.getSaleById.mockResolvedValue({ id: 'sale-a', status: 'cancelled' });

    await expect(salesCloudSyncHandler.pushOperation(operation(), { actorHandle }))
      .rejects.toMatchObject({ code: 'SHADOW_REQUIRES_RECONCILIATION', retryable: false });

    expect(mocks.completeShadowClaim).not.toHaveBeenCalled();
    expect(mocks.upsertSaleShadow).not.toHaveBeenCalled();
  });

  it('rejects a mismatched payload key before remote dispatch', async () => {
    await expect(salesCloudSyncHandler.pushOperation(operation({ payload: { ...payload, idempotencyKey: 'other-key' } }), { actorHandle }))
      .rejects.toThrow('SHADOW_REQUIRES_RECONCILIATION');

    expect(mocks.upsertSaleShadow).not.toHaveBeenCalled();
  });

  it('holds a retry from another device without calling Cloud', async () => {
    await expect(salesCloudSyncHandler.pushOperation(operation(), {
      actorHandle: { ...actorHandle, deviceRef: 'other-device' }
    })).rejects.toThrow('SHADOW_ORIGIN_REQUIRES_ORIGINAL_ACTOR_AND_DEVICE');
    expect(mocks.upsertSaleShadow).not.toHaveBeenCalled();
  });

  it('turns a remote idempotency hash mismatch into a terminal conflict', async () => {
    const error = Object.assign(new Error('PAYLOAD_HASH_MISMATCH'), { code: 'PAYLOAD_HASH_MISMATCH' });
    mocks.upsertSaleShadow.mockRejectedValue(error);

    await expect(salesCloudSyncHandler.pushOperation(operation(), { actorHandle })).resolves.toEqual({ conflict: true });

    expect(mocks.markConflict).toHaveBeenCalledWith('shadow-key-a', expect.objectContaining({
      code: 'SHADOW_REMOTE_IDEMPOTENCY_CONFLICT', serverCode: 'PAYLOAD_HASH_MISMATCH'
    }), { licenseKey: 'license-a', claimToken: 'claim-a' });
    expect(mocks.completeShadowClaim).not.toHaveBeenCalled();
  });
});
