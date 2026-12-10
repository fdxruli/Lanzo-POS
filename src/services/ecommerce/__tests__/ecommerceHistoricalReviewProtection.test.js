import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  state: null,
  get: vi.fn(),
  update: vi.fn(),
  put: vi.fn(),
  protectRemote: vi.fn(),
  remoteState: null,
  createOrder: vi.fn()
}));

vi.mock('../../../hooks/pos/useActiveOrders', () => ({
  useActiveOrders: {
    getState: () => mocks.state,
    setState: (updater) => {
      const next = typeof updater === 'function' ? updater(mocks.state) : updater;
      if (next && next !== mocks.state) mocks.state = { ...mocks.state, ...next };
    }
  }
}));

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: { getState: () => ({ licenseDetails: { license_key: 'test-license' }, currentDeviceRole: 'admin' }) }
}));

vi.mock('../ecommercePosDraftServiceBase', () => ({
  getEcommercePosContextIdentity: () => 'license:test-license'
}));

vi.mock('../../auth/actorRuntimeController', () => ({
  actorRuntimeController: {
    capture: () => ({
      actorKey: 'admin:device-a',
      actorType: 'admin',
      deviceRef: 'device-a',
      tenant: { opaqueId: 'tenant-a', databaseName: 'tenant-db-a' },
      assertCurrent: vi.fn()
    })
  }
}));

vi.mock('../../auth/actorOperationalHandoff', () => ({
  getPendingActorOperations: () => [],
  detachProtectedEcommerceReviewCheckoutOwnership: vi.fn(async () => true)
}));

vi.mock('../../db/dexie', () => ({
  db: {
    table: () => ({
      get: (...args) => mocks.get(...args),
      update: (...args) => mocks.update(...args),
      put: (...args) => mocks.put(...args)
    }),
    transaction: async (...args) => args.at(-1)()
  },
  STORES: { SALES: 'sales' }
}));

vi.mock('../ecommercePosConversionServiceBase', () => ({
  getEcommercePosConversionRemoteState: (_args) => Promise.resolve(mocks.remoteState),
  protectEcommercePosFinancialReview: (...args) => mocks.protectRemote(...args)
}));

import {
  protectHistoricalEcommerceFinancialReview,
  restoreProtectedEcommerceFinancialReview
} from '../ecommerceHistoricalReviewProtection';

const createOrder = (overrides = {}) => ({
  id: 'ecom-order-1',
  origin: 'ecommerce',
  ecommerceOrderId: 'order-1',
  ecommerceLicenseIdentity: 'license:test-license',
  ecommerceClaimToken: 'claim-token-1',
  ecommerceDraftStatus: 'prepared',
  items: [{ id: 'product-1', quantity: 1, unit_price: 10 }],
  total: 10,
  ...overrides
});

const createDurableOrder = (order) => ({
  ...order,
  status: 'open'
});

beforeEach(() => {
  vi.clearAllMocks();
  const order = createOrder();
  mocks.state = {
    activeOrders: new Map([[order.id, order]]),
    currentOrderId: order.id,
    createOrder: mocks.createOrder
  };
  mocks.get.mockResolvedValue(createDurableOrder(order));
  mocks.update.mockResolvedValue(1);
  mocks.put.mockResolvedValue(order.id);
  mocks.createOrder.mockImplementation(() => {
    mocks.state = { ...mocks.state, currentOrderId: 'new-commercial-order' };
    return 'new-commercial-order';
  });
  mocks.remoteState = { success: true, draftStatus: 'prepared', claimOwned: true };
  mocks.protectRemote.mockResolvedValue({
    success: true,
    orderId: order.ecommerceOrderId,
    generation: 'review-generation-1',
    state: 'review_protected',
    financialMode: 'unknown',
    dispatchAuthorized: false,
    terminalResolutionAuthorized: false
  });
});

describe('protectHistoricalEcommerceFinancialReview', () => {
  it('stores the unknown review and selects an independent commercial order', async () => {
    const order = mocks.state.activeOrders.get('ecom-order-1');

    const result = await protectHistoricalEcommerceFinancialReview({ orderId: order.id });

    expect(result).toMatchObject({ success: true, generation: 'review-generation-1' });
    expect(mocks.protectRemote).toHaveBeenCalledWith({ order });
    expect(mocks.update).toHaveBeenCalledWith(order.id, expect.objectContaining({
      isLockedForCheckout: true,
      ecommerceFinancialReviewState: 'review_protected',
      ecommerceFinancialReviewGeneration: 'review-generation-1',
      ecommerceCheckoutGateStatus: 'blocked'
    }));
    expect(mocks.state.activeOrders.get(order.id).ecommerceFinancialReview).toMatchObject({
      state: 'review_protected',
      financialMode: 'unknown',
      terminalResolution: null
    });
    expect(mocks.state.currentOrderId).toBe('new-commercial-order');
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);
  });

  it('keeps the active in-memory order blocked if local durable persistence fails', async () => {
    const order = mocks.state.activeOrders.get('ecom-order-1');
    mocks.update.mockResolvedValue(0);

    const result = await protectHistoricalEcommerceFinancialReview({ orderId: order.id });

    expect(result).toMatchObject({ success: false, protected: true, code: 'ECOMMERCE_REVIEW_LOCAL_PERSIST_PENDING' });
    expect(mocks.state.activeOrders.get(order.id)).toMatchObject({
      isLockedForCheckout: true,
      ecommerceFinancialReviewState: 'review_protected',
      ecommerceFinancialReviewPersistencePending: true,
      ecommerceCheckoutGateStatus: 'blocked'
    });
    expect(mocks.createOrder).not.toHaveBeenCalled();
  });

  it('retries an idempotently protected order until local review state is durable', async () => {
    const order = mocks.state.activeOrders.get('ecom-order-1');
    mocks.update.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    const first = await protectHistoricalEcommerceFinancialReview({ orderId: order.id });
    expect(first).toMatchObject({ success: false, protected: true });

    const retry = await protectHistoricalEcommerceFinancialReview({ orderId: order.id });

    expect(retry).toMatchObject({ success: true, generation: 'review-generation-1' });
    expect(mocks.protectRemote).toHaveBeenCalledTimes(2);
    expect(mocks.state.activeOrders.get(order.id).ecommerceFinancialReviewPersistencePending).toBe(false);
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);
  });

  it('retries a released server order without a cleared claim token', async () => {
    const order = createOrder({ ecommerceRemoteDraftStatus: 'released' });
    mocks.state = { ...mocks.state, activeOrders: new Map([[order.id, order]]) };
    mocks.get.mockResolvedValue(createDurableOrder(order));
    mocks.protectRemote
      .mockResolvedValueOnce({ success: false, code: 'ECOMMERCE_POS_DRAFT_TOKEN_INVALID' })
      .mockResolvedValueOnce({
        success: true,
        orderId: order.ecommerceOrderId,
        generation: 'review-generation-1',
        state: 'review_protected',
        financialMode: 'unknown',
        dispatchAuthorized: false,
        terminalResolutionAuthorized: false
      });
    mocks.remoteState = { success: true, draftStatus: 'released', claimOwned: false };

    const result = await protectHistoricalEcommerceFinancialReview({ orderId: order.id });

    expect(result.success).toBe(true);
    expect(mocks.protectRemote).toHaveBeenNthCalledWith(1, { order });
    expect(mocks.protectRemote).toHaveBeenNthCalledWith(2, { order, claimTokenOverride: null });
  });

  it('lets an administrator protect a demonstrably expired claim without reusing its token', async () => {
    const order = mocks.state.activeOrders.get('ecom-order-1');
    mocks.protectRemote
      .mockResolvedValueOnce({ success: false, code: 'ECOMMERCE_POS_DRAFT_TOKEN_INVALID' })
      .mockResolvedValueOnce({
        success: true, orderId: order.ecommerceOrderId, generation: 'review-generation-1',
        state: 'review_protected', financialMode: 'unknown', dispatchAuthorized: false,
        terminalResolutionAuthorized: false
      });
    mocks.remoteState = {
      success: true, draftStatus: 'prepared', claimOwned: false, claimValid: false,
      claimExpiresAt: '2020-01-01T00:00:00.000Z'
    };

    const result = await protectHistoricalEcommerceFinancialReview({ orderId: order.id });

    expect(result.success).toBe(true);
    expect(mocks.protectRemote).toHaveBeenNthCalledWith(2, { order, claimTokenOverride: null });
  });

  it('restores a server-protected historical review and selects a commercial order', async () => {
    const order = mocks.state.activeOrders.get('ecom-order-1');
    const financialReview = {
      orderId: order.ecommerceOrderId, ecommerceOrderId: order.ecommerceOrderId,
      generation: 'server-review-generation', state: 'review_protected', financialMode: 'unknown',
      protectedAt: '2026-12-10T10:00:00.000Z', protectedByActorKey: 'admin:original',
      protectedByDeviceRef: 'device-original', dispatchAuthorized: false,
      terminalResolutionAuthorized: false
    };

    const result = await restoreProtectedEcommerceFinancialReview({ orderId: order.id, financialReview });

    expect(result).toMatchObject({ success: true, generation: financialReview.generation });
    expect(mocks.update).toHaveBeenCalledWith(order.id, expect.objectContaining({
      ecommerceFinancialReviewGeneration: financialReview.generation,
      ecommerceFinancialReviewState: 'review_protected', isLockedForCheckout: true
    }));
    expect(mocks.state.activeOrders.get(order.id).ecommerceFinancialReview).toMatchObject({
      protectedByActorKey: 'admin:original', protectedByDeviceRef: 'device-original',
      generation: financialReview.generation
    });
    expect(mocks.state.activeOrders.get(order.id).ecommerceFinancialReviewPersistencePending).toBe(false);
    expect(mocks.state.currentOrderId).toBe('new-commercial-order');
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);
  });

  it('keeps a rehydrated review blocked when its durable row cannot be updated', async () => {
    const order = mocks.state.activeOrders.get('ecom-order-1');
    mocks.update.mockResolvedValue(0);
    const financialReview = {
      orderId: order.ecommerceOrderId, ecommerceOrderId: order.ecommerceOrderId,
      generation: 'server-review-generation', state: 'review_protected', financialMode: 'unknown',
      protectedAt: '2026-12-10T10:00:00.000Z', protectedByActorKey: 'admin:original',
      protectedByDeviceRef: 'device-original', dispatchAuthorized: false,
      terminalResolutionAuthorized: false
    };

    const result = await restoreProtectedEcommerceFinancialReview({ orderId: order.id, financialReview });

    expect(result).toMatchObject({ success: false, protected: true, code: 'ECOMMERCE_REVIEW_LOCAL_PERSIST_PENDING' });
    expect(mocks.state.activeOrders.get(order.id)).toMatchObject({
      isLockedForCheckout: true, ecommerceFinancialReviewPersistencePending: true
    });
    expect(mocks.createOrder).not.toHaveBeenCalled();
  });
});
