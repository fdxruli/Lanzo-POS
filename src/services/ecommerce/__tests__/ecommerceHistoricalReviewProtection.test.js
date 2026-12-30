import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  state: null,
  durableRow: null,
  get: vi.fn(),
  update: vi.fn(),
  put: vi.fn(),
  getRemoteOrder: vi.fn(),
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
  useAppStore: { getState: () => ({
    licenseDetails: { license_key: 'test-license', device_id: 'server-device-a' },
    currentDeviceRole: 'admin'
  }) }
}));

vi.mock('../ecommercePosDraftServiceBase', () => ({
  getEcommercePosContextIdentity: () => 'license:test-license',
  getEcommercePosDeviceIdentity: (licenseDetails) => licenseDetails?.device_id || null
}));

vi.mock('../ecommerceOrderServiceBase', () => ({
  getEcommerceOrder: (...args) => mocks.getRemoteOrder(...args)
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
import { detachProtectedEcommerceReviewCheckoutOwnership } from '../../auth/actorOperationalHandoff';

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

const persistDurableUpdate = async (id, updates) => {
  if (mocks.durableRow?.id !== id) return 0;
  mocks.durableRow = { ...mocks.durableRow, ...updates };
  return 1;
};

beforeEach(() => {
  vi.clearAllMocks();
  const order = createOrder();
  mocks.state = {
    activeOrders: new Map([[order.id, order]]),
    currentOrderId: order.id,
    createOrder: mocks.createOrder
  };
  mocks.durableRow = createDurableOrder(order);
  mocks.get.mockImplementation(async (id) => mocks.durableRow?.id === id ? { ...mocks.durableRow } : null);
  mocks.update.mockImplementation(async (id, updates) => {
    if (mocks.durableRow?.id !== id) return 0;
    mocks.durableRow = { ...mocks.durableRow, ...updates };
    return 1;
  });
  mocks.put.mockImplementation(async (row) => {
    mocks.durableRow = { ...row };
    return row.id;
  });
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
    protectedByActorKey: 'admin:device-a',
    protectedByDeviceRef: 'server-device-a',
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
    expect(mocks.durableRow.ecommerceFinancialReviewFence).toBeNull();
    expect(mocks.durableRow.ecommerceFinancialReview).toMatchObject({ state: 'review_protected' });
    expect(mocks.durableRow.ecommerceFinancialReview.protectedByDeviceRef).toBe('server-device-a');
    expect(detachProtectedEcommerceReviewCheckoutOwnership).toHaveBeenCalledWith(expect.objectContaining({
      serverDeviceId: 'server-device-a'
    }));
    expect(mocks.state.activeOrders.get(order.id).ecommerceFinancialReview).toMatchObject({
      state: 'review_protected',
      financialMode: 'unknown',
      terminalResolution: null
    });
    expect(mocks.state.currentOrderId).toBe('new-commercial-order');
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);
  });

  it('acquires the durable Local fence before sending the protection request', async () => {
    const order = mocks.state.activeOrders.get('ecom-order-1');
    let finishRemote;
    mocks.protectRemote.mockImplementation(() => new Promise(resolve => { finishRemote = resolve; }));

    const pendingProtection = protectHistoricalEcommerceFinancialReview({ orderId: order.id });
    await vi.waitFor(() => expect(mocks.protectRemote).toHaveBeenCalledTimes(1));

    expect(mocks.durableRow).toMatchObject({
      status: 'open',
      isLockedForCheckout: true,
      ecommerceFinancialReviewPersistencePending: true,
      ecommerceFinancialReviewFence: {
        kind: 'historical_review_protection_pending',
        state: 'server_protection_pending',
        orderId: order.id,
        ecommerceOrderId: order.ecommerceOrderId,
        licenseIdentity: 'license:test-license',
        actorKey: 'admin:device-a',
        deviceRef: 'device-a'
      }
    });
    expect(mocks.durableRow.ecommerceFinancialReviewGeneration).toBeUndefined();

    finishRemote({
      success: true, orderId: order.ecommerceOrderId, generation: 'review-generation-1',
      state: 'review_protected', financialMode: 'unknown', dispatchAuthorized: false,
      terminalResolutionAuthorized: false
    });
    await expect(pendingProtection).resolves.toMatchObject({ success: true });
  });

  it('retains the durable fence when the server protection result is unresolved', async () => {
    const order = mocks.state.activeOrders.get('ecom-order-1');
    mocks.protectRemote.mockResolvedValue({ success: false, code: 'NETWORK_OUTCOME_UNKNOWN' });

    const result = await protectHistoricalEcommerceFinancialReview({ orderId: order.id });

    expect(result).toMatchObject({ success: false, code: 'NETWORK_OUTCOME_UNKNOWN' });
    expect(mocks.durableRow.ecommerceFinancialReviewFence).toMatchObject({
      state: 'server_protection_pending', orderId: order.id
    });
    expect(mocks.state.activeOrders.get(order.id)).toMatchObject({
      isLockedForCheckout: true, ecommerceFinancialReviewPersistencePending: true
    });
    expect(mocks.createOrder).not.toHaveBeenCalled();
  });

  it('leaves an already bound FIN01 intent with its receipt recovery owner', async () => {
    const order = mocks.state.activeOrders.get('ecom-order-1');
    mocks.durableRow = { ...mocks.durableRow, checkoutFinancialIntentId: 'intent-existing' };

    const result = await protectHistoricalEcommerceFinancialReview({ orderId: order.id });

    expect(result).toMatchObject({ success: false, code: 'ECOMMERCE_SALE_VERIFICATION_PENDING' });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.protectRemote).not.toHaveBeenCalled();
  });

  it('keeps the active in-memory order blocked if local durable persistence fails', async () => {
    const order = mocks.state.activeOrders.get('ecom-order-1');
    mocks.update.mockImplementationOnce(persistDurableUpdate).mockImplementationOnce(async () => 0);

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
    mocks.update.mockImplementationOnce(persistDurableUpdate).mockImplementationOnce(async () => 0)
      .mockImplementationOnce(persistDurableUpdate).mockImplementationOnce(persistDurableUpdate);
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
    mocks.durableRow = createDurableOrder(order);
    mocks.protectRemote
      .mockResolvedValueOnce({ success: false, code: 'ECOMMERCE_POS_DRAFT_TOKEN_INVALID' })
      .mockResolvedValueOnce({
        success: true,
        orderId: order.ecommerceOrderId,
        generation: 'review-generation-1',
        state: 'review_protected',
        financialMode: 'unknown',
        protectedByActorKey: 'admin:device-a',
        protectedByDeviceRef: 'server-device-a',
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
        protectedByActorKey: 'admin:device-a', protectedByDeviceRef: 'server-device-a',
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

  it('durably fences an expired remote preparation before protecting it without a claim token', async () => {
    const remoteOrder = {
      id: 'order-remote-expired',
      code: 'EC-REMOTE-EXPIRED',
      status: 'accepted',
      fulfillmentMethod: 'pickup',
      timestamps: { createdAt: '2026-12-10T10:00:00.000Z' },
      totals: { subtotal: 10, total: 10, currency: 'MXN' },
      items: [{
        id: 'item-remote-1', sourceProductId: 'product-remote-1', productName: 'Producto histórico',
        quantity: 1, unitPrice: 10, lineTotal: 10
      }],
      posDraft: { status: 'prepared', draftId: 'ecom-order-remote-expired', expiresAt: '2020-01-01T00:00:00.000Z' },
      posConversion: { status: 'idle' },
      stockReservation: { status: 'expired' }
    };
    const orderId = `ecom-${remoteOrder.id}`;
    mocks.state = { ...mocks.state, activeOrders: new Map(), currentOrderId: null };
    mocks.durableRow = null;
    mocks.remoteState = {
      success: true,
      orderId: remoteOrder.id,
      orderStatus: 'accepted',
      draftStatus: 'prepared',
      claimOwned: false,
      claimValid: false,
      claimExpiresAt: '2020-01-01T00:00:00.000Z',
      conversionStatus: 'idle',
      convertedSaleId: null
    };
    mocks.getRemoteOrder.mockResolvedValue({ success: true, order: remoteOrder });

    const result = await protectHistoricalEcommerceFinancialReview({ orderId, remoteOrder });

    expect(result).toMatchObject({ success: true, generation: 'review-generation-1' });
    expect(mocks.get).toHaveBeenCalledWith(orderId);
    expect(mocks.getRemoteOrder).toHaveBeenCalledWith({
      licenseDetails: { license_key: 'test-license', device_id: 'server-device-a' },
      orderId: remoteOrder.id
    });
    expect(mocks.durableRow).toMatchObject({
      id: orderId,
      ecommerceOrderId: remoteOrder.id,
      ecommerceClaimToken: null,
      isLockedForCheckout: true,
      ecommerceFinancialReviewFence: null,
      ecommerceFinancialReviewState: 'review_protected'
    });
    expect(mocks.protectRemote).toHaveBeenCalledWith({
      order: expect.objectContaining({
        id: orderId,
        ecommerceOrderId: remoteOrder.id,
        ecommerceClaimToken: null,
        ecommerceDraftStatus: 'prepared'
      })
    });
    expect(mocks.durableRow.checkoutFinancialIntentId).toBeUndefined();
    expect(mocks.durableRow.checkoutFinancialIdempotencyKey).toBeUndefined();
    expect(mocks.state.activeOrders.get(orderId)).toMatchObject({
      isLockedForCheckout: true,
      ecommerceFinancialReviewState: 'review_protected',
      ecommerceFinancialReview: { financialMode: 'unknown' }
    });
    expect(mocks.state.currentOrderId).toBe('new-commercial-order');
  });

  it('refuses a remote preparation whose claim has not expired before writing any Local fence', async () => {
    const remoteOrder = {
      id: 'order-remote-live',
      status: 'accepted',
      items: [],
      totals: { total: 0 },
      posDraft: { status: 'prepared' },
      posConversion: { status: 'idle' },
      stockReservation: { status: 'expired' }
    };
    const orderId = `ecom-${remoteOrder.id}`;
    mocks.state = { ...mocks.state, activeOrders: new Map(), currentOrderId: null };
    mocks.durableRow = null;
    mocks.remoteState = {
      success: true,
      orderId: remoteOrder.id,
      orderStatus: 'accepted',
      draftStatus: 'prepared',
      claimOwned: false,
      claimValid: false,
      claimExpiresAt: '2999-01-01T00:00:00.000Z',
      conversionStatus: 'idle',
      convertedSaleId: null
    };
    mocks.getRemoteOrder.mockResolvedValue({ success: true, order: remoteOrder });

    const result = await protectHistoricalEcommerceFinancialReview({ orderId, remoteOrder });

    expect(result).toMatchObject({ success: false, code: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' });
    expect(mocks.put).not.toHaveBeenCalled();
    expect(mocks.protectRemote).not.toHaveBeenCalled();
    expect(mocks.state.activeOrders.has(orderId)).toBe(false);
  });

  it('restores a server-protected historical review and selects a commercial order', async () => {
    const order = mocks.state.activeOrders.get('ecom-order-1');
    const financialReview = {
      orderId: order.ecommerceOrderId, ecommerceOrderId: order.ecommerceOrderId,
      generation: 'server-review-generation', state: 'review_protected', financialMode: 'unknown',
      protectedAt: '2026-12-10T10:00:00.000Z', protectedByActorKey: 'admin:original',
      protectedByDeviceRef: 'server-device-a', dispatchAuthorized: false,
      terminalResolutionAuthorized: false
    };
    mocks.getRemoteOrder.mockResolvedValue({
      success: true,
      order: {
        id: order.ecommerceOrderId,
        financialStatus: { financialState: 'review_protected', review: financialReview }
      }
    });

    const result = await restoreProtectedEcommerceFinancialReview({ orderId: order.id, financialReview });

    expect(result).toMatchObject({ success: true, generation: financialReview.generation });
    expect(mocks.update).toHaveBeenCalledWith(order.id, expect.objectContaining({
      ecommerceFinancialReviewGeneration: financialReview.generation,
      ecommerceFinancialReviewState: 'review_protected', isLockedForCheckout: true
    }));
    expect(mocks.state.activeOrders.get(order.id).ecommerceFinancialReview).toMatchObject({
      protectedByActorKey: 'admin:original', protectedByDeviceRef: 'server-device-a',
      generation: financialReview.generation
    });
    expect(mocks.state.activeOrders.get(order.id).ecommerceFinancialReviewPersistencePending).toBe(false);
    expect(mocks.state.currentOrderId).toBe('new-commercial-order');
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);
  });

  it('does not restore a protected review from another server device', async () => {
    const order = mocks.state.activeOrders.get('ecom-order-1');
    const financialReview = {
      orderId: order.ecommerceOrderId, ecommerceOrderId: order.ecommerceOrderId,
      generation: 'server-review-generation', state: 'review_protected', financialMode: 'unknown',
      protectedAt: '2026-12-10T10:00:00.000Z', protectedByActorKey: 'admin:device-a',
      protectedByDeviceRef: 'server-device-other', dispatchAuthorized: false,
      terminalResolutionAuthorized: false
    };

    await expect(restoreProtectedEcommerceFinancialReview({ orderId: order.id, financialReview }))
      .resolves.toMatchObject({ success: false, code: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' });
    expect(mocks.getRemoteOrder).not.toHaveBeenCalled();
    expect(mocks.createOrder).not.toHaveBeenCalled();
  });

  it('keeps a rehydrated review blocked when its durable row cannot be updated', async () => {
    const order = mocks.state.activeOrders.get('ecom-order-1');
    mocks.update.mockImplementationOnce(persistDurableUpdate).mockImplementationOnce(async () => 0);
    const financialReview = {
      orderId: order.ecommerceOrderId, ecommerceOrderId: order.ecommerceOrderId,
      generation: 'server-review-generation', state: 'review_protected', financialMode: 'unknown',
      protectedAt: '2026-12-10T10:00:00.000Z', protectedByActorKey: 'admin:original',
      protectedByDeviceRef: 'server-device-a', dispatchAuthorized: false,
      terminalResolutionAuthorized: false
    };
    mocks.getRemoteOrder.mockResolvedValue({
      success: true,
      order: {
        id: order.ecommerceOrderId,
        financialStatus: { financialState: 'review_protected', review: financialReview }
      }
    });

    const result = await restoreProtectedEcommerceFinancialReview({ orderId: order.id, financialReview });

    expect(result).toMatchObject({ success: false, protected: true, code: 'ECOMMERCE_REVIEW_LOCAL_PERSIST_PENDING' });
    expect(mocks.state.activeOrders.get(order.id)).toMatchObject({
      isLockedForCheckout: true, ecommerceFinancialReviewPersistencePending: true
    });
    expect(mocks.createOrder).not.toHaveBeenCalled();
  });
});
