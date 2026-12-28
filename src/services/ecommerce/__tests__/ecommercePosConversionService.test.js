import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  order: null,
  state: null,
  updateOrder: vi.fn(),
  unlockOrder: vi.fn(),
  removeEcommerceDraftLocal: vi.fn(),
  getSale: vi.fn(),
  firstSale: vi.fn(),
  financialIntent: null,
  financialIntents: [],
  getFinancialIntent: vi.fn(),
  inspectReceipt: vi.fn(),
  bindPreparedCloudIntent: vi.fn(),
  recoverFinancialIntent: vi.fn(),
  verifyCommittedSale: vi.fn(),
  rpc: vi.fn(),
  updateSale: vi.fn(),
  actorHandle: null,
  actorState: null,
  getReceipt: vi.fn(),
  intentKeyLookup: vi.fn(),
  project: vi.fn(),
  applyProjection: vi.fn(),
  owners: vi.fn(() => []),
  operations: vi.fn(() => []),
  refreshOwnership: vi.fn()
}));

vi.mock('../../../hooks/pos/useActiveOrders', () => ({
  useActiveOrders: {
    getState: () => mocks.state,
    setState: update => Object.assign(mocks.state, update(mocks.state))
  }
}));

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: {
    getState: () => ({
      licenseDetails: { license_key: 'LIC-1', device_id: 'server-device-a' },
      currentDeviceRole: 'admin',
      currentStaffUser: null
    })
  }
}));

vi.mock('../../db/dexie', () => ({
  db: {
    transaction: async (...args) => args.at(-1)(),
    table: () => ({
      get: (...args) => mocks.getSale(...args),
      toArray: async () => mocks.financialIntents,
      where: () => ({
        equals: (...args) => {
          mocks.intentKeyLookup(...args);
          return { first: vi.fn(async () => mocks.financialIntent) };
        },
        anyOf: types => ({
          filter: predicate => ({
            toArray: async () => mocks.financialIntents
              .filter(intent => types.includes(intent.operationType))
              .filter(predicate)
          })
        })
      }),
      update: (...args) => mocks.updateSale(...args),
      filter: () => ({ first: (...args) => mocks.firstSale(...args) })
    })
  },
  STORES: { SALES: 'sales', TRANSACTION_LOG: 'transaction_log', FINANCIAL_INTENTS: 'financial_intents' }
}));

vi.mock('../../salesCloud/salesCloudCashierService', () => ({
  salesCloudCashierService: {
    verifyCommittedSale: (...args) => mocks.verifyCommittedSale(...args)
  }
}));

vi.mock('../../supabase', () => ({
  supabaseClient: {
    rpc: (...args) => mocks.rpc(...args)
  }
}));

vi.mock('../../auth/actorRuntimeController', () => ({
  actorRuntimeController: {
    getState: () => mocks.actorState,
    capture: vi.fn(() => mocks.actorHandle)
  }
}));

vi.mock('../../auth/actorOperationalHandoff', () => ({
  getActorCheckoutOwnerships: () => mocks.owners(),
  getPendingActorOperations: () => mocks.operations(),
  runTrackedActorOperationWithHandle: async (handle, label, operation) => operation({ handle }),
  refreshPersistedActorCheckoutOwnership: (...args) => mocks.refreshOwnership(...args)
}));

vi.mock('../../sync/posSyncClient', () => ({
  buildPosSyncAuthContext: vi.fn(async () => ({
    licenseKey: 'LIC-1',
    deviceFingerprint: 'device-a',
    securityToken: 'security-token',
    staffSessionToken: null
  }))
}));

vi.mock('../ecommercePosDraftServiceBase', () => ({
  getEcommercePosContextIdentity: () => 'license-a',
  getEcommercePosDeviceIdentity: (licenseDetails) => licenseDetails?.device_id || null
}));

vi.mock('../../financial/financialIntentLedger', () => ({
  runFinancialProjectionUnderLease: args => mocks.project(args),
  assertFinancialIntentRecoveryAuthority: vi.fn(),
  releaseFinancialIntentRecoveryClaim: async ({ intentId, leaseId }) => {
    if (mocks.financialIntent?.id === intentId && mocks.financialIntent.recoveryLeaseId === leaseId) {
      Object.assign(mocks.financialIntent, { recoveryLeaseId: null, recoveryLeaseUntil: null });
    }
  },
  bindPreparedCloudEcommerceFinancialIntent: (...args) => mocks.bindPreparedCloudIntent(...args),
  getFinancialIntent: (...args) => mocks.getFinancialIntent(...args),
  inspectCheckoutFinancialReceipt: (...args) => mocks.inspectReceipt(...args),
  getFinancialIntentReceiptForRecovery: (...args) => mocks.getReceipt(...args)
}));

vi.mock('../../financial/financialIntentRecovery', () => ({
  recoverFinancialIntent: (...args) => mocks.recoverFinancialIntent(...args)
}));

vi.mock('../../financial/financialProjectionRegistry', () => ({
  applyFinancialProjection: (...args) => mocks.applyProjection(...args)
}));

import {
  ECOMMERCE_CONVERSION_STATUS,
  getEcommerceConversionKey
} from '../ecommercePosCheckoutConversion';
import {
  rollbackEcommercePaymentConfirmationBeforeDispatch
} from '../ecommercePosPaymentConfirmationRecovery';
import {
  ECOMMERCE_SALE_READ_FAILED,
  ECOMMERCE_SALE_VERIFICATION_PENDING,
  closeEcommerceCloudPreparation,
  completeEcommercePosConversionRemote,
  getEcommerceActorIdentity,
  getEcommerceFinancialIntent,
  inspectEcommercePosOrderFinancialState,
  getEcommercePosConversionRemoteState,
  persistEcommerceCheckoutMetadata,
  protectEcommercePosFinancialReview,
  finalizeReconciledEcommerceSale,
  retryEcommerceConversionConfirmation,
  finalizeEcommerceConversionLocally,
  recoverEcommercePosConversion,
  restoreLocalEcommerceConfirmation
} from '../ecommercePosConversionService';

const createOrder = (overrides = {}) => ({
  id: 'ecom-order-1',
  origin: 'ecommerce',
  ecommerceOrderId: 'order-1',
  ecommerceLicenseIdentity: 'license-a',
  ecommerceClaimToken: 'claim-token',
  checkoutAttemptId: 'checkout-attempt-1',
  ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE,
  ecommerceConversionAttemptId: 'attempt-1',
  ecommerceConversionActorIdentity: 'admin:device',
  isLockedForCheckout: true,
  ecommerceRemoteConversionStatus: 'reserved',
  ecommerceRemoteConversionStartedAt: '2026-07-11T20:00:00.000Z',
  ecommerceSaleExecutionMode: 'cloud_cashier_inventory',
  ecommerceCheckoutSnapshot: {
    ecommerceConversionKey: getEcommerceConversionKey('order-1')
  },
  ...overrides
});

const remoteState = (overrides = {}) => ({
  success: true,
  contractVersion: 2,
  orderId: 'order-1',
  orderStatus: 'accepted',
  draftStatus: 'prepared',
  draftId: 'ecom-order-1',
  claimOwned: true,
  claimValid: true,
  conversionStatus: 'reserved',
  conversionOwned: true,
  conversionAttemptId: 'attempt-1',
  reservedSaleId: 'ecom-order-1',
  conversionStartedAt: '2026-07-11T20:00:00.000Z',
  conversionKey: getEcommerceConversionKey('order-1'),
  convertedSaleId: null,
  ...overrides
});

const configureState = (order) => {
  mocks.order = order;
  mocks.state = {
    activeOrders: new Map([[order.id, order]]),
    updateOrder: mocks.updateOrder,
    updateEcommerceCheckoutState: (orderId, patch) => {
      const current = mocks.state.activeOrders.get(orderId);
      const updated = { ...current, ...patch };
      mocks.state.activeOrders.set(orderId, updated);
      return updated;
    },
    unlockOrder: mocks.unlockOrder,
    removeEcommerceDraftLocal: mocks.removeEcommerceDraftLocal
  };
  mocks.updateOrder.mockImplementation((orderId, patch) => {
    const current = mocks.state.activeOrders.get(orderId);
    mocks.state.activeOrders.set(orderId, { ...current, ...patch });
    return true;
  });
  mocks.updateSale.mockResolvedValue(1);
};

const configureCompletedCloudRecovery = ({ rowOverrides = {}, extraIntents = [] } = {}) => {
  const generation = 'cloud-generation-1';
  const financialKey = `ecommerce:order-1:${generation}`;
  const order = createOrder({
    ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.ERROR,
    ecommerceCloudAuthorityGeneration: generation,
    ecommerceCloudAuthorityState: 'cloud_active',
    ecommerceCloudAuthorityDeviceRef: 'server-device',
    ecommerceCloudLocalDeviceRef: 'device-a',
    ecommerceCloudTenantOpaqueId: 'tenant-a',
    ecommerceCloudTenantDatabaseName: 'lanzo-tenant-a',
    ecommerceConversionAttemptId: 'cloud-attempt-1',
    ecommercePaymentConfirmedAt: '2026-12-10T12:00:00.000Z',
    ecommerceCheckoutSnapshot: {
      ecommerceOrderId: 'order-1',
      ecommerceConversionKey: getEcommerceConversionKey('order-1')
    },
    ecommerceCanonicalCheckoutAttemptId: 'checkout-attempt-1',
    checkoutActorKey: 'admin:device',
    checkoutDeviceRef: 'device-a',
    checkoutTenantOpaqueId: 'tenant-a',
    checkoutTenantDatabaseName: 'lanzo-tenant-a'
  });
  configureState(order);
  const intent = {
    id: 'intent-cloud-1',
    operationType: 'sale.cashier_inventory',
    idempotencyKey: financialKey,
    requestHash: 'sha256:cloud-request',
    requestPayload: { sale: {
      id: order.id,
      local_sale_id: order.id,
      sales_channel: 'ecommerce',
      ecommerce_order_id: order.ecommerceOrderId,
      metadata: {
        ecommerceConversionKey: getEcommerceConversionKey(order.ecommerceOrderId),
        cloudInventoryEffects: true
      }
    } },
    responsePayload: { success: true, sale: { id: order.id } },
    originActorKey: 'admin:device',
    originDeviceRef: 'device-a',
    originTenantOpaqueId: 'tenant-a',
    originTenantDatabaseName: 'lanzo-tenant-a',
    status: 'COMPLETED',
    projectionStatus: 'APPLIED',
    dispatchAttemptCount: 1
  };
  let durable = {
    id: order.id,
    origin: 'ecommerce',
    status: 'closed',
    sourceMode: 'cloud_committed',
    isLockedForCheckout: false,
    fulfillmentStatus: 'cancelled',
    ecommerceOrderId: order.ecommerceOrderId,
    ecommerceLicenseIdentity: order.ecommerceLicenseIdentity,
    ecommerceClaimToken: order.ecommerceClaimToken,
    ecommerceCloudAuthorityGeneration: generation,
    ecommerceCloudAuthorityState: 'cloud_active',
    ecommerceCloudAuthorityDeviceRef: 'server-device',
    ecommerceCloudLocalDeviceRef: 'device-a',
    ecommerceCloudTenantOpaqueId: 'tenant-a',
    ecommerceCloudTenantDatabaseName: 'lanzo-tenant-a',
    ecommerceCloudBoundRequestHash: intent.requestHash,
    ecommerceConversionAttemptId: order.ecommerceConversionAttemptId,
    ecommerceConversionActorIdentity: order.ecommerceConversionActorIdentity,
    checkoutAttemptId: order.checkoutAttemptId,
    checkoutActorKey: 'admin:device',
    checkoutDeviceRef: 'device-a',
    checkoutTenantOpaqueId: 'tenant-a',
    checkoutTenantDatabaseName: 'lanzo-tenant-a',
    checkoutFinancialIntentId: intent.id,
    checkoutFinancialIdempotencyKey: intent.idempotencyKey,
    cashSessionId: 'session-original',
    inventoryEffectStatus: 'applied',
    ...rowOverrides
  };
  mocks.financialIntent = intent;
  mocks.financialIntents = [intent, ...extraIntents];
  mocks.getFinancialIntent.mockResolvedValue(intent);
  mocks.inspectReceipt.mockResolvedValue({ receipt: { status: 'COMPLETED' } });
  mocks.recoverFinancialIntent.mockResolvedValue({ outcome: 'receipt_confirmed' });
  mocks.getSale.mockImplementation(async id => id === order.id ? durable : undefined);
  mocks.updateSale.mockImplementation(async (id, patch) => {
    if (id !== order.id) return 0;
    durable = { ...durable, ...patch };
    return 1;
  });
  mocks.removeEcommerceDraftLocal.mockImplementation(id => {
    mocks.state.activeOrders.delete(id);
    return { success: true };
  });
  return { order, intent, getDurable: () => durable };
};

beforeEach(() => {
  vi.clearAllMocks();
  configureState(createOrder());
  mocks.removeEcommerceDraftLocal.mockImplementation(id => {
    mocks.state.activeOrders.delete(id);
    return { success: true };
  });
  mocks.getSale.mockResolvedValue(undefined);
  mocks.actorHandle = {
    actorKey: 'admin:device',
    deviceRef: 'device-a',
    tenant: { opaqueId: 'tenant-a', databaseName: 'lanzo-tenant-a' },
    assertCurrent: vi.fn()
  };
  mocks.actorState = { status: 'granted', actorKey: 'admin:device' };
  mocks.firstSale.mockResolvedValue(null);
  mocks.verifyCommittedSale.mockResolvedValue({ success: true, exists: false });
  mocks.getReceipt.mockReset();
  mocks.refreshOwnership.mockResolvedValue([]);
  mocks.financialIntent = null;
  mocks.financialIntents = [];
  mocks.getFinancialIntent.mockImplementation(async () => mocks.financialIntent);
  mocks.inspectReceipt.mockResolvedValue({ receipt: { status: 'NOT_FOUND' } });
  mocks.bindPreparedCloudIntent.mockResolvedValue({
    orderId: 'ecom-order-1', remoteOrderId: 'order-1', generation: 'cloud-generation-1'
  });
  mocks.recoverFinancialIntent.mockReset();
  mocks.unlockOrder.mockResolvedValue({ success: true });
  mocks.rpc.mockImplementation(async (name) => {
    if (name === 'ecommerce_get_pos_conversion_state') {
      return { data: remoteState(), error: null };
    }
    if (name === 'ecommerce_get_pos_financial_review_v1') {
      return { data: { success: true, orderId: 'order-1', protected: false }, error: null };
    }
    if (name === 'ecommerce_resolve_pos_cloud_sale_v1') {
      return { data: {
        success: true, generation: 'cloud-generation-1', convertedSaleId: 'ecom-order-1',
        state: 'cloud_sale_confirmed', contractVersion: 2, conversionStatus: 'completed'
      }, error: null };
    }
    if (name === 'ecommerce_get_pos_cloud_authority_v1') {
      return { data: {
        success: true, contractVersion: 2, orderId: 'order-1',
        generation: 'cloud-generation-1', state: 'cloud_sale_confirmed',
        actorKey: 'admin:device', deviceRef: 'server-device', draftId: 'ecom-order-1',
        orderStatus: 'converted_to_sale', draftStatus: 'prepared',
        conversionStatus: 'completed', attemptId: 'cloud-attempt-1',
        reservedSaleId: 'ecom-order-1', conversionKey: 'ecommerce:order-1',
        convertedSaleId: 'ecom-order-1', financialKey: 'ecommerce:order-1:cloud-generation-1',
        requestHash: 'sha256:cloud-request'
      }, error: null };
    }
    if (name === 'ecommerce_cancel_pos_conversion') {
      return {
        data: {
          success: true,
          changed: true,
          contractVersion: 2,
          conversionStatus: 'idle'
        },
        error: null
      };
    }
    throw new Error(`Unexpected RPC: ${name}`);
  });
});

describe('closeEcommerceCloudPreparation', () => {
  it('closes only the exact unbound Cloud generation and validates its terminal proof', async () => {
    const order = createOrder({
      ecommerceCloudAuthorityGeneration: '22222222-2222-4222-8222-222222222222',
      ecommerceCloudAuthorityState: 'cloud_preparing',
      ecommerceCloudAuthorityDeviceRef: 'server-device',
      ecommerceCloudLocalDeviceRef: 'device-a',
      ecommerceCloudTenantOpaqueId: 'tenant-a',
      ecommerceCloudTenantDatabaseName: 'lanzo-tenant-a',
      ecommerceConversionAttemptId: '33333333-3333-4333-8333-333333333333',
      ecommerceConversionActorIdentity: 'admin:device'
    });
    configureState(order);
    mocks.rpc.mockResolvedValueOnce({ data: {
      success: true, idempotent: false, state: 'cloud_closed_before_binding',
      generation: order.ecommerceCloudAuthorityGeneration,
      attemptId: order.ecommerceConversionAttemptId,
      terminalResolution: { kind: 'cloud_closed_before_binding',
        generation: order.ecommerceCloudAuthorityGeneration,
        attemptId: order.ecommerceConversionAttemptId,
        closedAt: '2026-12-11T10:00:00.000Z' }
    }, error: null });

    const result = await closeEcommerceCloudPreparation({ order });

    expect(result).toMatchObject({ success: true, terminalResolution: {
      kind: 'cloud_closed_before_binding', generation: order.ecommerceCloudAuthorityGeneration
    } });
    expect(mocks.rpc).toHaveBeenCalledWith('ecommerce_close_pos_cloud_preparation_v1', expect.objectContaining({
      p_order_id: order.ecommerceOrderId,
      p_generation: order.ecommerceCloudAuthorityGeneration
    }));
  });

  it('keeps a payment-confirmed generation protected instead of closing it', async () => {
    const order = createOrder({
      ecommerceCloudAuthorityGeneration: '22222222-2222-4222-8222-222222222222',
      ecommerceCloudAuthorityState: 'cloud_preparing',
      ecommerceCloudLocalDeviceRef: 'device-a',
      ecommerceCloudTenantOpaqueId: 'tenant-a',
      ecommerceCloudTenantDatabaseName: 'lanzo-tenant-a',
      ecommerceConversionActorIdentity: 'admin:device',
      ecommercePaymentConfirmedAt: '2026-12-11T09:00:00.000Z'
    });
    configureState(order);

    await expect(closeEcommerceCloudPreparation({ order })).resolves.toMatchObject({
      success: false, code: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED'
    });
    expect(mocks.rpc).not.toHaveBeenCalledWith('ecommerce_close_pos_cloud_preparation_v1', expect.anything());
  });
});

describe('protectEcommercePosFinancialReview', () => {
  it('passes a cleared historical claim as null without authorizing dispatch or resolution', async () => {
    const order = createOrder({ ecommerceClaimToken: null });
    mocks.rpc.mockResolvedValueOnce({
      data: {
        success: true,
        orderId: order.ecommerceOrderId,
        generation: 'review-generation-1',
        state: 'review_protected',
        financialMode: 'unknown',
        protectedByActorKey: 'admin:device',
        protectedByDeviceRef: 'server-device-a',
        dispatchAuthorized: false,
        terminalResolutionAuthorized: false
      },
      error: null
    });

    const result = await protectEcommercePosFinancialReview({
      order,
      claimTokenOverride: null
    });

    expect(result).toMatchObject({
      success: true,
      generation: 'review-generation-1',
      dispatchAuthorized: false,
      terminalResolutionAuthorized: false
    });
    expect(mocks.rpc).toHaveBeenCalledWith('ecommerce_protect_pos_financial_review_v1', expect.objectContaining({
      p_order_id: order.ecommerceOrderId,
      p_claim_token: null
    }));
  });

  it.each([
    ['actor', { protectedByActorKey: 'admin:other', protectedByDeviceRef: 'server-device-a' }],
    ['device', { protectedByActorKey: 'admin:device', protectedByDeviceRef: 'server-device-other' }]
  ])('rejects a protected review response bound to another %s', async (_identity, identity) => {
    const order = createOrder({ ecommerceClaimToken: null });
    mocks.rpc.mockResolvedValueOnce({
      data: {
        success: true,
        orderId: order.ecommerceOrderId,
        generation: 'review-generation-foreign',
        state: 'review_protected',
        financialMode: 'unknown',
        ...identity,
        dispatchAuthorized: false,
        terminalResolutionAuthorized: false
      },
      error: null
    });

    await expect(protectEcommercePosFinancialReview({ order, claimTokenOverride: null }))
      .resolves.toMatchObject({ success: false, code: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED' });
  });
});

describe('historical financial review remote reads', () => {
  it('reads a protected historical review without requiring a claim token', async () => {
    const order = createOrder({ ecommerceClaimToken: null, ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.IDLE });
    configureState(order);
    mocks.rpc.mockImplementation(async (name) => {
      if (name === 'ecommerce_get_pos_conversion_state') {
        return { data: remoteState({ draftStatus: 'none', claimOwned: false, claimValid: false }), error: null };
      }
      if (name === 'ecommerce_get_pos_financial_review_v1') {
        return { data: {
          success: true, orderId: order.ecommerceOrderId, protected: true,
          generation: 'historical-generation', state: 'review_protected', financialMode: 'unknown',
          protectedAt: '2026-12-10T10:00:00.000Z', protectedByActorKey: 'admin:original',
          protectedByDeviceRef: 'device-original', originalConversionAttemptId: null,
          originalConversionSaleId: null, originalConversionKey: null, originalDraftId: null,
          dispatchAuthorized: false, terminalResolutionAuthorized: false
        }, error: null };
      }
      throw new Error(`Unexpected RPC: ${name}`);
    });

    const result = await getEcommercePosConversionRemoteState({ order });

    expect(result).toMatchObject({
      success: true, claimOwned: false,
      financialReview: {
        generation: 'historical-generation', state: 'review_protected', financialMode: 'unknown',
        orderId: order.ecommerceOrderId, dispatchAuthorized: false,
        terminalResolutionAuthorized: false
      }
    });
    expect(mocks.rpc.mock.calls.map(([name]) => name)).toEqual([
      'ecommerce_get_pos_conversion_state', 'ecommerce_get_pos_financial_review_v1'
    ]);
    expect(mocks.rpc.mock.calls[0][1].p_claim_token).toBeNull();
  });
});

describe('inspectEcommercePosOrderFinancialState', () => {
  const detail = {
    id: 'order-1',
    posDraft: { draftId: 'ecom-order-1', claimToken: 'claim-token' }
  };

  it('reports missing original references without making an RPC call', async () => {
    const result = await inspectEcommercePosOrderFinancialState({
      order: { ...detail, posDraft: { draftId: null, claimToken: null } }
    });

    expect(result).toMatchObject({ success: false, outcome: 'indeterminate', protected: true });
    expect(result.message).toContain('referencias originales');
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.getReceipt).not.toHaveBeenCalled();
  });

  it('distinguishes the same terminal prepayment with no FIN01 intent', async () => {
    configureState(createOrder({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommerceCheckoutLifecycleVersion: 1,
      ecommercePaymentConfirmedAt: null
    }));

    const result = await inspectEcommercePosOrderFinancialState({ order: detail });

    expect(result).toMatchObject({
      success: true,
      outcome: 'prepayment_without_intent',
      protected: true,
      remote: { conversionStatus: 'reserved', conversionAttemptId: 'attempt-1' }
    });
    expect(mocks.getReceipt).not.toHaveBeenCalled();
    expect(mocks.updateOrder).not.toHaveBeenCalled();
    expect(mocks.rpc.mock.calls.map(([name]) => name)).toEqual(['ecommerce_get_pos_conversion_state', 'ecommerce_get_pos_financial_review_v1']);
    expect(mocks.verifyCommittedSale).not.toHaveBeenCalled();
  });

  it('does not classify prepayment as resumable when the remote conversion belongs to another attempt', async () => {
    configureState(createOrder({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommerceCheckoutLifecycleVersion: 1,
      ecommercePaymentConfirmedAt: null
    }));
    mocks.rpc.mockResolvedValueOnce({
      data: remoteState({ conversionAttemptId: 'another-attempt' }),
      error: null
    });

    const result = await inspectEcommercePosOrderFinancialState({ order: detail });

    expect(result).toMatchObject({
      success: false,
      outcome: 'indeterminate',
      ownershipFailureFields: ['conversionAttemptId']
    });
    expect(result.message).toContain('conversionAttemptId');
    expect(mocks.getReceipt).not.toHaveBeenCalled();
    expect(mocks.updateOrder).not.toHaveBeenCalled();
  });

  it('uses the deterministic key only to read FIN01 when both stored references are absent', async () => {
    const conversionKey = getEcommerceConversionKey('order-1');
    configureState(createOrder({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommerceCheckoutLifecycleVersion: 1,
      ecommercePaymentConfirmedAt: null,
      ecommerceCheckoutSnapshot: {}
    }));
    mocks.rpc.mockResolvedValueOnce({
      data: remoteState({
        conversionStatus: 'idle', conversionOwned: false, conversionAttemptId: null,
        reservedSaleId: null, conversionKey: null
      }),
      error: null
    });
    mocks.financialIntent = {
      id: 'intent-read-only-candidate',
      idempotencyKey: conversionKey,
      operationType: 'sale.cashier_inventory',
      status: 'PREPARED',
      dispatchAttemptCount: 0,
      originActorKey: 'admin:device',
      originTenantOpaqueId: 'tenant-a',
      originTenantDatabaseName: 'lanzo-tenant-a',
      requestPayload: { sale: {
        local_sale_id: 'ecom-order-1',
        ecommerce_order_id: 'order-1',
        metadata: { ecommerceConversionKey: conversionKey, ecommerceOrderId: 'order-1' }
      } }
    };

    const result = await inspectEcommercePosOrderFinancialState({ order: detail });

    expect(mocks.intentKeyLookup).toHaveBeenCalledWith(conversionKey);
    expect(result).toMatchObject({
      success: false,
      outcome: 'indeterminate',
      intentStatus: 'PREPARED',
      ownershipFailureFields: ['conversionStatus', 'conversionOwned', 'conversionAttemptId', 'reservedSaleId', 'conversionKey'],
      lookupReferenceSource: 'deterministic_read_only_candidate',
      diagnostic: { classification: 'prepayment_without_reservation', remoteConversionStatus: 'idle' }
    });
    expect(mocks.getReceipt).not.toHaveBeenCalled();
    expect(mocks.updateOrder).not.toHaveBeenCalled();
    expect(mocks.updateSale).not.toHaveBeenCalled();
    expect(mocks.verifyCommittedSale).not.toHaveBeenCalled();
    expect(mocks.rpc.mock.calls.map(([name]) => name)).toEqual(['ecommerce_get_pos_conversion_state', 'ecommerce_get_pos_financial_review_v1']);
  });

  it('shows PREPARED without dispatch and never dispatches it during verification', async () => {
    const conversionKey = getEcommerceConversionKey('order-1');
    mocks.financialIntent = {
      id: 'intent-a',
      idempotencyKey: conversionKey,
      operationType: 'sale.cashier_inventory',
      status: 'PREPARED',
      dispatchAttemptCount: 0,
      originActorKey: 'admin:device',
      originTenantOpaqueId: 'tenant-a',
      originTenantDatabaseName: 'lanzo-tenant-a',
      requestPayload: { sale: {
        local_sale_id: 'ecom-order-1',
        ecommerce_order_id: 'order-1',
        metadata: { ecommerceConversionKey: conversionKey, ecommerceOrderId: 'order-1' }
      } }
    };

    const result = await inspectEcommercePosOrderFinancialState({ order: detail });

    expect(result).toMatchObject({
      success: true,
      outcome: 'prepared_without_dispatch',
      intentStatus: 'PREPARED',
      dispatchAttemptCount: 0
    });
    expect(mocks.getReceipt).not.toHaveBeenCalled();
    expect(mocks.updateOrder).not.toHaveBeenCalled();
    expect(mocks.rpc.mock.calls.map(([name]) => name)).toEqual(['ecommerce_get_pos_conversion_state', 'ecommerce_get_pos_financial_review_v1']);
    expect(mocks.verifyCommittedSale).not.toHaveBeenCalled();
  });

  it('classifies a processing receipt as dispatched and protected', async () => {
    const conversionKey = getEcommerceConversionKey('order-1');
    mocks.financialIntent = {
      id: 'intent-a',
      idempotencyKey: conversionKey,
      operationType: 'sale.cashier_inventory',
      status: 'PENDING_RECEIPT',
      dispatchAttemptCount: 1,
      originActorKey: 'admin:device',
      originTenantOpaqueId: 'tenant-a',
      originTenantDatabaseName: 'lanzo-tenant-a',
      requestPayload: { sale: {
        local_sale_id: 'ecom-order-1',
        ecommerce_order_id: 'order-1',
        metadata: { ecommerceConversionKey: conversionKey, ecommerceOrderId: 'order-1' }
      } }
    };
    mocks.getReceipt.mockResolvedValue({ status: 'PROCESSING' });

    const result = await inspectEcommercePosOrderFinancialState({ order: detail });

    expect(result).toMatchObject({
      success: true,
      outcome: 'intent_dispatched',
      intentStatus: 'PENDING_RECEIPT',
      dispatchAttemptCount: 1,
      receiptStatus: 'PROCESSING'
    });
    expect(mocks.getReceipt).toHaveBeenCalledWith(expect.objectContaining({ actorHandle: mocks.actorHandle }));
    expect(mocks.verifyCommittedSale).not.toHaveBeenCalled();
    expect(mocks.updateOrder).not.toHaveBeenCalled();
    expect(mocks.updateSale).not.toHaveBeenCalled();
  });

  it('classifies the original completed receipt without a cloud sale probe', async () => {
    const conversionKey = getEcommerceConversionKey('order-1');
    mocks.financialIntent = {
      id: 'intent-a',
      idempotencyKey: conversionKey,
      operationType: 'sale.cashier_inventory',
      status: 'PENDING_RECEIPT',
      dispatchAttemptCount: 1,
      originActorKey: 'admin:device',
      originTenantOpaqueId: 'tenant-a',
      originTenantDatabaseName: 'lanzo-tenant-a',
      requestPayload: { sale: {
        local_sale_id: 'ecom-order-1',
        ecommerce_order_id: 'order-1',
        metadata: { ecommerceConversionKey: conversionKey, ecommerceOrderId: 'order-1' }
      } }
    };
    mocks.getReceipt.mockResolvedValue({ status: 'COMPLETED' });

    const result = await inspectEcommercePosOrderFinancialState({ order: detail });

    expect(result).toMatchObject({
      success: true,
      outcome: 'receipt_confirmed',
      intentStatus: 'COMPLETED',
      dispatchAttemptCount: 1
    });
    expect(mocks.getReceipt).toHaveBeenCalledWith(expect.objectContaining({
      intent: mocks.financialIntent, actorHandle: mocks.actorHandle
    }));
    expect(mocks.verifyCommittedSale).not.toHaveBeenCalled();
    expect(mocks.updateOrder).not.toHaveBeenCalled();
    expect(mocks.updateSale).not.toHaveBeenCalled();
  });

  it('reads the original receipt after dispatch without writing or retrying the intent', async () => {
    const conversionKey = getEcommerceConversionKey('order-1');
    mocks.financialIntent = {
      id: 'intent-a',
      idempotencyKey: conversionKey,
      operationType: 'sale.cashier_inventory',
      status: 'PENDING_RECEIPT',
      dispatchAttemptCount: 1,
      originActorKey: 'admin:device',
      originTenantOpaqueId: 'tenant-a',
      originTenantDatabaseName: 'lanzo-tenant-a',
      requestPayload: { sale: {
        local_sale_id: 'ecom-order-1',
        ecommerce_order_id: 'order-1',
        metadata: { ecommerceConversionKey: conversionKey, ecommerceOrderId: 'order-1' }
      } }
    };
    mocks.getReceipt.mockResolvedValue({ status: 'NOT_FOUND' });

    const result = await inspectEcommercePosOrderFinancialState({ order: detail });

    expect(result).toMatchObject({
      success: false,
      outcome: 'indeterminate',
      intentStatus: 'PENDING_RECEIPT',
      dispatchAttemptCount: 1,
      receiptStatus: 'NOT_FOUND'
    });
    expect(mocks.getReceipt).toHaveBeenCalledWith(expect.objectContaining({
      intent: mocks.financialIntent, actorHandle: mocks.actorHandle
    }));
    expect(mocks.updateOrder).not.toHaveBeenCalled();
    expect(mocks.updateSale).not.toHaveBeenCalled();
    expect(mocks.verifyCommittedSale).not.toHaveBeenCalled();
    expect(mocks.rpc.mock.calls.map(([name]) => name)).toEqual(['ecommerce_get_pos_conversion_state', 'ecommerce_get_pos_financial_review_v1']);
  });
});

describe('recoverEcommercePosConversion', () => {
  it('keeps verified prepayment resumable without probing cloud sale state', async () => {
    configureState(createOrder({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommerceCheckoutLifecycleVersion: 1,
      ecommercePaymentConfirmedAt: null
    }));

    const result = await recoverEcommercePosConversion({ orderId: 'ecom-order-1' });

    expect(result).toMatchObject({
      success: true,
      recoveredStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      prepayment: true,
      changed: false
    });
    expect(mocks.verifyCommittedSale).not.toHaveBeenCalled();
    expect(mocks.rpc.mock.calls.map(([name]) => name)).toEqual(['ecommerce_get_pos_conversion_state', 'ecommerce_get_pos_financial_review_v1']);
    expect(mocks.unlockOrder).not.toHaveBeenCalled();
    expect(mocks.state.activeOrders.get('ecom-order-1')).toMatchObject({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommercePaymentConfirmedAt: null,
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceConversionAttemptId: 'attempt-1'
    });
  });

  it('keeps prepayment protected when the reserved attempt belongs to another identity', async () => {
    configureState(createOrder({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommerceCheckoutLifecycleVersion: 1,
      ecommercePaymentConfirmedAt: null
    }));
    mocks.rpc.mockResolvedValueOnce({
      data: remoteState({ conversionAttemptId: 'other-attempt' }),
      error: null
    });

    const result = await recoverEcommercePosConversion({ orderId: 'ecom-order-1' });
    const protectedOrder = mocks.state.activeOrders.get('ecom-order-1');

    expect(result).toMatchObject({
      success: false,
      code: 'ECOMMERCE_PREPAYMENT_RESERVATION_UNVERIFIED',
      saleVerificationPending: true
    });
    expect(protectedOrder).toMatchObject({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.ERROR,
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceConversionAttemptId: 'attempt-1',
      isLockedForCheckout: true
    });
    expect(mocks.verifyCommittedSale).not.toHaveBeenCalled();
    expect(mocks.unlockOrder).not.toHaveBeenCalled();
  });

  it('keeps a local prepayment locked when the remote conversion is idle', async () => {
    configureState(createOrder({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommerceCheckoutLifecycleVersion: 1,
      ecommercePaymentConfirmedAt: null
    }));
    mocks.rpc.mockResolvedValueOnce({
      data: remoteState({
        conversionStatus: 'idle', conversionOwned: false, conversionAttemptId: null,
        reservedSaleId: null, conversionKey: null
      }),
      error: null
    });

    const result = await recoverEcommercePosConversion({ orderId: 'ecom-order-1' });
    const protectedOrder = mocks.state.activeOrders.get('ecom-order-1');

    expect(result).toMatchObject({
      success: false,
      code: 'ECOMMERCE_PREPAYMENT_RESERVATION_UNVERIFIED',
      diagnostic: { classification: 'prepayment_without_reservation', remoteConversionStatus: 'idle' }
    });
    expect(protectedOrder).toMatchObject({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.ERROR,
      ecommerceRemoteConversionStatus: 'idle',
      ecommerceConversionAttemptId: 'attempt-1',
      isLockedForCheckout: true,
      ecommerceCheckoutDiagnostic: { classification: 'prepayment_without_reservation' }
    });
    expect(mocks.verifyCommittedSale).not.toHaveBeenCalled();
    expect(mocks.unlockOrder).not.toHaveBeenCalled();
    expect(mocks.rpc.mock.calls.map(([name]) => name)).toEqual(['ecommerce_get_pos_conversion_state', 'ecommerce_get_pos_financial_review_v1']);
  });

  it('recovers a cloud sale missing from Dexie without cancelling the reservation', async () => {
    mocks.verifyCommittedSale.mockResolvedValue({
      success: true,
      exists: true,
      saleId: 'ecom-order-1',
      cloudSaleId: 'cloud-sale-1',
      localSale: {
        id: 'ecom-order-1',
        status: 'closed',
        metadata: { ecommerceConversionKey: getEcommerceConversionKey('order-1') }
      }
    });

    const result = await recoverEcommercePosConversion({ orderId: 'ecom-order-1' });
    const updated = mocks.state.activeOrders.get('ecom-order-1');

    expect(result).toMatchObject({
      success: true,
      recoveredStatus: ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING,
      saleId: 'ecom-order-1'
    });
    expect(updated).toMatchObject({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING,
      ecommerceConvertedSaleId: 'ecom-order-1',
      ecommerceRemoteConversionStatus: 'reserved'
    });
    expect(mocks.rpc).not.toHaveBeenCalledWith(
      'ecommerce_cancel_pos_conversion',
      expect.anything()
    );
    expect(mocks.unlockOrder).not.toHaveBeenCalled();
  });

  it('keeps the reservation when the cloud verification is uncertain', async () => {
    mocks.verifyCommittedSale.mockResolvedValue({
      success: false,
      code: ECOMMERCE_SALE_VERIFICATION_PENDING,
      message: 'Cloud temporalmente no disponible'
    });

    const result = await recoverEcommercePosConversion({ orderId: 'ecom-order-1' });
    const updated = mocks.state.activeOrders.get('ecom-order-1');

    expect(result).toMatchObject({
      success: false,
      code: ECOMMERCE_SALE_VERIFICATION_PENDING,
      saleVerificationPending: true
    });
    expect(updated.ecommerceConversionAttemptId).toBe('attempt-1');
    expect(updated.ecommerceCheckoutSnapshot).toEqual({
      ecommerceConversionKey: getEcommerceConversionKey('order-1')
    });
    expect(updated).toMatchObject({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.ERROR,
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceCheckoutGateStatus: 'blocked'
    });
    expect(mocks.rpc).not.toHaveBeenCalledWith(
      'ecommerce_cancel_pos_conversion',
      expect.anything()
    );
  });

  it('keeps an unversioned processing attempt protected after local and cloud absence', async () => {
    mocks.verifyCommittedSale.mockResolvedValue({ success: true, exists: false });

    const result = await recoverEcommercePosConversion({ orderId: 'ecom-order-1' });
    const updated = mocks.state.activeOrders.get('ecom-order-1');

    expect(result).toMatchObject({
      success: false,
      code: ECOMMERCE_SALE_VERIFICATION_PENDING,
      saleVerificationPending: true
    });
    expect(mocks.rpc).not.toHaveBeenCalledWith('ecommerce_cancel_pos_conversion', expect.anything());
    expect(mocks.unlockOrder).not.toHaveBeenCalled();
    expect(updated).toMatchObject({
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceConversionAttemptId: 'attempt-1',
      ecommerceCheckoutSnapshot: { ecommerceConversionKey: getEcommerceConversionKey('order-1') },
      isLockedForCheckout: true
    });
  });

  it('fails closed when the local idempotency read fails', async () => {
    mocks.getSale.mockRejectedValueOnce(new Error('DEXIE_READ_FAILED'));

    const result = await recoverEcommercePosConversion({ orderId: 'ecom-order-1' });
    const updated = mocks.state.activeOrders.get('ecom-order-1');

    expect(result).toMatchObject({
      success: false,
      code: ECOMMERCE_SALE_READ_FAILED,
      saleVerificationPending: true
    });
    expect(updated.ecommerceRemoteConversionStatus).toBe('reserved');
    expect(mocks.verifyCommittedSale).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalledWith(
      'ecommerce_cancel_pos_conversion',
      expect.anything()
    );
  });

  it('keeps an unversioned payment_pending attempt protected after positive absence', async () => {
    configureState(createOrder({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommerceSaleExecutionMode: 'local'
    }));

    const result = await recoverEcommercePosConversion({ orderId: 'ecom-order-1' });

    expect(result).toMatchObject({
      success: false,
      code: ECOMMERCE_SALE_VERIFICATION_PENDING,
      saleVerificationPending: true
    });
    expect(mocks.verifyCommittedSale).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalledWith('ecommerce_cancel_pos_conversion', expect.anything());
    expect(mocks.unlockOrder).not.toHaveBeenCalled();
  });

  it('keeps prepared Cloud recovery receipt-only until explicit same-intent resumption', async () => {
    const generation = 'cloud-generation-1';
    const key = `ecommerce:order-1:${generation}`;
    const order = createOrder({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.ERROR,
      ecommerceCloudAuthorityGeneration: generation,
      ecommerceCloudAuthorityState: 'cloud_preparing',
      ecommerceCloudAuthorityDeviceRef: 'server-device',
      ecommerceCloudLocalDeviceRef: 'device-a',
      ecommerceCloudTenantOpaqueId: 'tenant-a',
      ecommerceCloudTenantDatabaseName: 'lanzo-tenant-a',
      ecommerceCloudBoundRequestHash: null,
      ecommerceCanonicalCheckoutAttemptId: 'checkout-attempt-1',
      checkoutActorKey: 'admin:device',
      checkoutDeviceRef: 'device-a',
      checkoutTenantOpaqueId: 'tenant-a',
      checkoutTenantDatabaseName: 'lanzo-tenant-a',
      ecommerceConversionAttemptId: 'cloud-attempt-1',
      ecommercePaymentConfirmedAt: '2026-12-10T12:00:00.000Z',
      checkoutFinancialIntentId: 'intent-cloud-1',
      checkoutFinancialIdempotencyKey: key,
      ecommerceCheckoutSnapshot: {
        ecommerceOrderId: 'order-1',
        ecommerceConversionKey: getEcommerceConversionKey('order-1')
      }
    });
    configureState(order);
    const requestPayload = { sale: {
      id: order.id,
      local_sale_id: order.id,
      sales_channel: 'ecommerce',
      ecommerce_order_id: order.ecommerceOrderId,
      metadata: { ecommerceConversionKey: getEcommerceConversionKey(order.ecommerceOrderId) }
    } };
    mocks.financialIntent = {
      id: 'intent-cloud-1',
      operationType: 'sale.cashier_inventory',
      idempotencyKey: key,
      requestHash: 'sha256:cloud-request',
      requestPayload,
      originActorKey: 'admin:device',
      originDeviceRef: 'device-a',
      originTenantOpaqueId: 'tenant-a',
      originTenantDatabaseName: 'lanzo-tenant-a',
      status: 'PREPARED',
      dispatchAttemptCount: 0
    };
    mocks.financialIntents = [mocks.financialIntent];

    const automatic = await recoverEcommercePosConversion({ orderId: order.id });
    expect(automatic).toMatchObject({ success: true, needsExplicitRecovery: true, receiptStatus: 'NOT_FOUND' });
    expect(mocks.bindPreparedCloudIntent).not.toHaveBeenCalled();
    expect(mocks.recoverFinancialIntent).not.toHaveBeenCalled();

    mocks.getSale.mockResolvedValue({
      id: order.id, origin: 'ecommerce', status: 'closed', sourceMode: 'cloud_committed',
      ecommerceOrderId: order.ecommerceOrderId, ecommerceLicenseIdentity: order.ecommerceLicenseIdentity,
      ecommerceClaimToken: order.ecommerceClaimToken,
      ecommerceCloudAuthorityGeneration: generation, ecommerceCloudAuthorityState: 'cloud_active',
      ecommerceCloudAuthorityDeviceRef: 'server-device', ecommerceCloudLocalDeviceRef: 'device-a',
      ecommerceCloudTenantOpaqueId: 'tenant-a', ecommerceCloudTenantDatabaseName: 'lanzo-tenant-a',
      ecommerceCloudBoundRequestHash: 'sha256:cloud-request',
      ecommerceConversionActorIdentity: order.ecommerceConversionActorIdentity,
      ecommerceConversionAttemptId: order.ecommerceConversionAttemptId,
      checkoutAttemptId: order.checkoutAttemptId, checkoutActorKey: 'admin:device',
      checkoutDeviceRef: 'device-a', checkoutTenantOpaqueId: 'tenant-a',
      checkoutTenantDatabaseName: 'lanzo-tenant-a',
      checkoutFinancialIntentId: 'intent-cloud-1', checkoutFinancialIdempotencyKey: key
    });
    mocks.recoverFinancialIntent.mockImplementation(async () => {
      mocks.financialIntent = {
        ...mocks.financialIntent,
        status: 'COMPLETED',
        projectionStatus: 'APPLIED',
        responsePayload: { success: true, sale: { id: order.id } }
      };
      return { outcome: 'first_dispatch' };
    });

    const resumed = await recoverEcommercePosConversion({ orderId: order.id, allowPreparedFirstDispatch: true });
    expect(resumed).toMatchObject({ success: true, saleId: order.id, recoveredStatus: 'completed' });
    expect(mocks.bindPreparedCloudIntent).toHaveBeenCalledWith(expect.objectContaining({
      intentId: 'intent-cloud-1', orderId: order.id, licenseKey: 'LIC-1', actorHandle: mocks.actorHandle
    }));
    expect(mocks.recoverFinancialIntent).toHaveBeenCalledWith(expect.objectContaining({
      intentId: 'intent-cloud-1',
      cloudAuthority: { orderId: order.id, remoteOrderId: order.ecommerceOrderId, generation }
    }));
    expect(mocks.rpc).toHaveBeenCalledWith('ecommerce_resolve_pos_cloud_sale_v1', expect.objectContaining({
      p_order_id: order.ecommerceOrderId, p_generation: generation, p_financial_key: key,
      p_request_hash: 'sha256:cloud-request'
    }));
    expect(mocks.updateSale).toHaveBeenCalled();
  });

  it('recognizes an already confirmed Cloud sale, projects only its local state, and clears its settled PWA checkout ownership', async () => {
    const { order, getDurable } = configureCompletedCloudRecovery();

    const result = await recoverEcommercePosConversion({ orderId: order.id });

    expect(result).toMatchObject({ success: true, recoveredStatus: 'completed', saleId: order.id });
    expect(mocks.recoverFinancialIntent).toHaveBeenCalledOnce();
    expect(mocks.bindPreparedCloudIntent).not.toHaveBeenCalled();
    expect(mocks.rpc).toHaveBeenCalledWith('ecommerce_resolve_pos_cloud_sale_v1', expect.objectContaining({
      p_order_id: order.ecommerceOrderId,
      p_generation: order.ecommerceCloudAuthorityGeneration,
      p_financial_key: 'ecommerce:order-1:cloud-generation-1',
      p_request_hash: 'sha256:cloud-request'
    }));
    expect(mocks.updateSale).toHaveBeenCalledWith(order.id, expect.objectContaining({
      ecommerceCloudAuthorityState: 'cloud_sale_confirmed',
      ecommerceConversionStatus: 'completed',
      ecommerceConvertedSaleId: order.id,
      isLockedForCheckout: false
    }));
    expect(getDurable()).toMatchObject({
      status: 'closed', sourceMode: 'cloud_committed', fulfillmentStatus: 'cancelled',
      cashSessionId: 'session-original', inventoryEffectStatus: 'applied'
    });
    expect(mocks.refreshOwnership).toHaveBeenCalledExactlyOnceWith({ tenant: mocks.actorHandle.tenant });
    expect(mocks.state.activeOrders.has(order.id)).toBe(false);
    expect(mocks.refreshOwnership.mock.invocationCallOrder[0])
      .toBeGreaterThan(mocks.removeEcommerceDraftLocal.mock.invocationCallOrder[0]);
  });

  it.each([
    ['license', { ecommerceLicenseIdentity: 'other-license' }],
    ['order', { ecommerceOrderId: 'other-order' }],
    ['sale', { id: 'other-sale' }],
    ['actor', { ecommerceConversionActorIdentity: 'admin:other' }],
    ['device', { ecommerceCloudLocalDeviceRef: 'device-b' }],
    ['financial intent', { checkoutFinancialIntentId: 'intent-other' }],
    ['financial key', { checkoutFinancialIdempotencyKey: 'ecommerce:other' }],
    ['request hash', { ecommerceCloudBoundRequestHash: 'sha256:other' }]
  ])('preserves the local protection when the confirmed projection has a mismatched %s', async (_label, rowOverrides) => {
    const { order } = configureCompletedCloudRecovery({ rowOverrides });

    const result = await recoverEcommercePosConversion({ orderId: order.id });

    expect(result).toMatchObject({ success: false, code: 'ECOMMERCE_CLOUD_FINALIZATION_PENDING' });
    expect(mocks.refreshOwnership).not.toHaveBeenCalled();
    expect(mocks.removeEcommerceDraftLocal).not.toHaveBeenCalled();
    expect(mocks.state.activeOrders.get(order.id)).toMatchObject({
      ecommerceCloudAuthorityGeneration: order.ecommerceCloudAuthorityGeneration,
      ecommerceConversionAttemptId: order.ecommerceConversionAttemptId,
      isLockedForCheckout: true
    });
  });

  it('keeps a completed Cloud sale protected when a distinct financial intent is still pending for its local sale', async () => {
    const orderId = 'ecom-order-1';
    const { order } = configureCompletedCloudRecovery({ extraIntents: [{
      id: 'intent-distinct-pending',
      operationType: 'sale.cashier_inventory',
      idempotencyKey: 'ecommerce:order-1:other-generation',
      requestHash: 'sha256:distinct-request',
      requestPayload: { sale: { local_sale_id: orderId } },
      status: 'PENDING_RECEIPT',
      dispatchAttemptCount: 1
    }] });

    const result = await recoverEcommercePosConversion({ orderId: order.id });

    expect(result).toMatchObject({ success: false, code: 'ECOMMERCE_FINANCIAL_INTENT_IDENTITY_MISMATCH' });
    expect(mocks.inspectReceipt).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalledWith('ecommerce_resolve_pos_cloud_sale_v1', expect.anything());
    expect(mocks.refreshOwnership).not.toHaveBeenCalled();
    expect(mocks.removeEcommerceDraftLocal).not.toHaveBeenCalled();
  });
});

describe('durable ecommerce checkout ownership', () => {
  const makeIntent = (overrides = {}) => ({
    id: 'intent-ecommerce-1',
    idempotencyKey: getEcommerceConversionKey('order-1'),
    operationType: 'sale.cashier_inventory',
    status: 'PREPARED',
    originActorKey: 'admin:device',
    originTenantOpaqueId: 'tenant-a',
    originTenantDatabaseName: 'lanzo-tenant-a',
    requestPayload: {
      sale: {
        id: 'ecom-order-1',
        local_sale_id: 'ecom-order-1',
        ecommerce_order_id: 'order-1',
        metadata: {
          ecommerceConversionKey: getEcommerceConversionKey('order-1'),
          ecommerceOrderId: 'order-1'
        }
      }
    },
    ...overrides
  });

  it('does not overwrite a completed legacy sale with a queued pending metadata write', async () => {
    const order = createOrder({ ecommerceConversionStatus: 'confirmation_pending' });
    configureState(order);
    mocks.getSale.mockResolvedValue({ ...order, status: 'closed', ecommerceConversionStatus: 'completed' });
    expect(await persistEcommerceCheckoutMetadata(order.id, order.ecommerceConversionAttemptId)).toBe(false);
    expect(mocks.updateSale).not.toHaveBeenCalled();
  });

  it('persists only operational ecommerce state under the durable attempt and business identity', async () => {
    const order = createOrder({
      ecommerceCheckoutLifecycleVersion: 1,
      ecommercePaymentConfirmedAt: null,
      ecommerceConversionStatus: 'payment_pending'
    });
    configureState(order);
    mocks.getSale.mockResolvedValue({
      id: order.id,
      status: 'open',
      origin: 'ecommerce',
      checkoutAttemptId: order.checkoutAttemptId,
      ecommerceLicenseIdentity: order.ecommerceLicenseIdentity,
      ecommerceOrderId: order.ecommerceOrderId,
      ecommerceConversionAttemptId: order.ecommerceConversionAttemptId,
      ecommerceConversionActorIdentity: order.ecommerceConversionActorIdentity,
      ecommerceClaimToken: order.ecommerceClaimToken
    });

    await expect(persistEcommerceCheckoutMetadata(order.id, order.ecommerceConversionAttemptId)).resolves.toBe(true);

    expect(mocks.updateSale).toHaveBeenCalledWith(order.id, expect.objectContaining({
      ecommerceCheckoutLifecycleVersion: 1,
      ecommercePaymentConfirmedAt: null,
      ecommerceConversionAttemptId: 'attempt-1',
      ecommerceConversionActorIdentity: 'admin:device'
    }));
    const persistedFields = mocks.updateSale.mock.calls[0][1];
    expect(persistedFields).not.toHaveProperty('total');
    expect(persistedFields).not.toHaveProperty('items');
  });

  it('reverts a confirmed payment only with exact durable ownership and no FIN01 intent', async () => {
    const confirmedAt = '2026-07-12T05:01:00.000Z';
    const order = createOrder({
      checkoutAttemptId: 'checkout-attempt-1',
      ecommerceCanonicalCheckoutAttemptId: 'checkout-attempt-1',
      ecommercePaymentConfirmedAt: confirmedAt,
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE,
      checkoutActorKey: 'admin:device',
      checkoutDeviceRef: 'device-a'
    });
    configureState(order);
    mocks.getSale.mockResolvedValue({ ...order, status: 'open' });

    await expect(rollbackEcommercePaymentConfirmationBeforeDispatch({
      orderId: order.id,
      attemptId: order.ecommerceConversionAttemptId,
      checkoutAttemptId: order.checkoutAttemptId,
      expectedConfirmedAt: confirmedAt,
      expectedLicenseIdentity: order.ecommerceLicenseIdentity
    })).resolves.toMatchObject({ success: true, reverted: true });

    expect(mocks.updateSale).toHaveBeenCalledWith(order.id, expect.objectContaining({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommercePaymentConfirmedAt: null,
      ecommerceSaleExecutionMode: null
    }));
    expect(mocks.state.activeOrders.get(order.id)).toMatchObject({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommercePaymentConfirmedAt: null,
      ecommerceRemoteConversionStatus: 'reserved'
    });
  });

  it('keeps the attempt protected when a FIN01 intent exists even without dispatch evidence', async () => {
    const confirmedAt = '2026-07-12T05:01:00.000Z';
    const order = createOrder({
      checkoutAttemptId: 'checkout-attempt-1',
      ecommerceCanonicalCheckoutAttemptId: 'checkout-attempt-1',
      ecommercePaymentConfirmedAt: confirmedAt,
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE,
      checkoutActorKey: 'admin:device',
      checkoutDeviceRef: 'device-a'
    });
    configureState(order);
    mocks.getSale.mockResolvedValue({ ...order, status: 'open' });
    mocks.financialIntents = [{
      operationType: 'sale.cashier_inventory',
      status: 'PREPARED',
      dispatchAttemptCount: 0,
      requestPayload: { sale: { local_sale_id: order.id } }
    }];

    await expect(rollbackEcommercePaymentConfirmationBeforeDispatch({
      orderId: order.id,
      attemptId: order.ecommerceConversionAttemptId,
      checkoutAttemptId: order.checkoutAttemptId,
      expectedConfirmedAt: confirmedAt,
      expectedLicenseIdentity: order.ecommerceLicenseIdentity
    })).resolves.toMatchObject({ success: false, code: 'ECOMMERCE_PREPAYMENT_EVIDENCE_INCOMPLETE' });

    expect(mocks.updateSale).not.toHaveBeenCalled();
    expect(mocks.state.activeOrders.get(order.id)).toMatchObject({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE,
      ecommercePaymentConfirmedAt: confirmedAt
    });
  });

  it('uses the active ActorRuntime key to distinguish administrators sharing the same device', () => {
    expect(getEcommerceActorIdentity()).toBe('admin:device');
    mocks.actorState = { status: 'granted', actorKey: 'admin:another-admin' };
    expect(getEcommerceActorIdentity()).toBe('admin:another-admin');
  });

  it('refuses durable metadata writes when the business or checkout attempt differs', async () => {
    const order = createOrder();
    configureState(order);
    mocks.getSale.mockResolvedValue({
      id: order.id,
      status: 'open',
      origin: 'ecommerce',
      checkoutAttemptId: 'another-checkout-attempt',
      ecommerceLicenseIdentity: order.ecommerceLicenseIdentity,
      ecommerceOrderId: order.ecommerceOrderId,
      ecommerceConversionAttemptId: order.ecommerceConversionAttemptId,
      ecommerceConversionActorIdentity: order.ecommerceConversionActorIdentity
    });

    await expect(persistEcommerceCheckoutMetadata(order.id, order.ecommerceConversionAttemptId)).resolves.toBe(false);
    expect(mocks.updateSale).not.toHaveBeenCalled();
  });

  it('rejects a financial intent owned by another actor or business', async () => {
    const order = createOrder();
    mocks.financialIntent = makeIntent({ originActorKey: 'staff:other' });
    await expect(getEcommerceFinancialIntent(order)).resolves.toMatchObject({
      blocked: true,
      code: 'ECOMMERCE_FINANCIAL_INTENT_OWNER_MISMATCH'
    });

    mocks.financialIntent = makeIntent({ originTenantOpaqueId: 'tenant-b' });
    await expect(getEcommerceFinancialIntent(order)).resolves.toMatchObject({
      blocked: true,
      code: 'ECOMMERCE_FINANCIAL_INTENT_OWNER_MISMATCH'
    });
  });

  it('reconciles an exact existing legacy Cloud sale without sending financial authority', async () => {
    const order = createOrder({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.IDLE,
      ecommerceConversionAttemptId: null,
      ecommerceRemoteClaimOwned: false,
      ecommerceRemoteConversionOwned: false
    });
    mocks.getSale.mockResolvedValue({
      id: 'ecom-order-1',
      ecommerceOrderId: 'order-1',
      salesChannel: 'ecommerce',
      sourceMode: 'cloud_committed'
    });
    mocks.rpc.mockResolvedValueOnce({ data: {
      success: true, changed: true, orderId: 'order-1', orderStatus: 'converted_to_sale',
      conversionStatus: 'completed', convertedSaleId: 'ecom-order-1', saleFolio: 'V-000066'
    }, error: null });

    await expect(completeEcommercePosConversionRemote({ order, saleId: 'ecom-order-1' })).resolves.toMatchObject({
      success: true, changed: true, convertedSaleId: 'ecom-order-1', saleFolio: 'V-000066'
    });

    expect(mocks.getSale).toHaveBeenCalledWith('ecom-order-1');
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('ecommerce_reconcile_pos_financial_sale_v1', {
      p_license_key: 'LIC-1',
      p_device_fingerprint: 'device-a',
      p_security_token: 'security-token',
      p_staff_session_token: null,
      p_order_id: 'order-1'
    });
  });

  it('completes the live legacy reservation through its original RPC after FIN01 commits', async () => {
    const order = createOrder({ ecommerceRemoteConversionOwned: true });
    mocks.getSale.mockResolvedValue({
      id: 'ecom-order-1', ecommerceOrderId: 'order-1',
      salesChannel: 'ecommerce', sourceMode: 'cloud_committed'
    });
    mocks.rpc.mockResolvedValueOnce({ data: {
      success: true, changed: true, orderId: 'order-1', orderStatus: 'converted_to_sale',
      conversionStatus: 'completed', convertedSaleId: 'ecom-order-1', contractVersion: 2
    }, error: null });

    await expect(completeEcommercePosConversionRemote({ order, saleId: 'ecom-order-1' })).resolves.toMatchObject({
      success: true, changed: true, conversionStatus: 'completed', convertedSaleId: 'ecom-order-1'
    });

    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('ecommerce_complete_pos_conversion', expect.objectContaining({
      p_order_id: 'order-1', p_claim_token: 'claim-token', p_attempt_id: 'attempt-1',
      p_sale_id: 'ecom-order-1', p_conversion_key: 'ecommerce:order-1', p_draft_id: 'ecom-order-1'
    }));
    expect(mocks.rpc).not.toHaveBeenCalledWith('ecommerce_reconcile_pos_financial_sale_v1', expect.anything());
  });

  it('does not reuse the legacy reconciliation route after a new review generation protects the order', async () => {
    const order = createOrder({
      ecommerceFinancialReviewGeneration: 'review-generation-1',
      ecommerceFinancialReviewState: 'review_protected'
    });
    mocks.getSale.mockResolvedValue({
      id: 'ecom-order-1', ecommerceOrderId: 'order-1',
      salesChannel: 'ecommerce', sourceMode: 'cloud_committed'
    });

    await expect(completeEcommercePosConversionRemote({ order, saleId: 'ecom-order-1' })).resolves.toMatchObject({
      success: false, code: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED'
    });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});

describe('restoreLocalEcommerceConfirmation', () => {
  const id = 'ecom-order-1';
  beforeEach(() => {
    mocks.state.activeOrders.clear();
    mocks.getSale.mockImplementation(async key => key === id ? {
      id, status: 'closed', salesChannel: 'ecommerce', ecommerceOrderId: 'order-1',
      postEffectsCompleted: true, localReceiptId: 'receipt-a',
      checkoutAttemptId: 'local-attempt', localCheckoutAttemptId: 'local-attempt',
      localCommitBinding: mocks.actorHandle,
      metadata: { ecommerceConversionKey: 'ecommerce:order-1' },
      ecommerceLocalConfirmation: {
        attemptId: 'attempt-1', claimToken: 'claim-token', licenseIdentity: 'license-a',
        paymentConfirmedAt: '2026-12-20T19:00:00Z',
        snapshot: { ecommerceOrderId: 'order-1', ecommerceConversionKey: 'ecommerce:order-1' }
      }
    } : { status: 'COMPLETED', type: 'SALE', saleId: id });
  });

  it('restores only the original sale for confirmation', async () => {
    expect(await restoreLocalEcommerceConfirmation({ ecommerceOrderId: 'order-1' }))
      .toEqual({ success: true, draftId: id });
    expect(mocks.state.activeOrders.get(id)).toMatchObject({
      ecommerceCheckoutGateStatus: 'blocked', ecommerceConversionStatus: 'confirmation_pending',
      ecommerceConvertedSaleId: id, isLockedForCheckout: false
    });
  });

  it('rejects a different reservation attempt', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: remoteState({ conversionAttemptId: 'other-attempt' }), error: null });
    expect(await restoreLocalEcommerceConfirmation({ ecommerceOrderId: 'order-1' })).toMatchObject({ success: false });
    expect(mocks.state.activeOrders.size).toBe(0);
  });

  it('rejects uncommitted or missing durable receipt evidence', async () => {
    mocks.getSale.mockResolvedValueOnce({ id, status: 'closed' });
    expect(await restoreLocalEcommerceConfirmation({ ecommerceOrderId: 'order-1' })).toMatchObject({ success: false });
    expect(mocks.state.activeOrders.size).toBe(0);
  });

  it('observes an already linked sale after response loss without sending another completion', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: remoteState({
      conversionStatus: 'completed', conversionAttemptId: null, convertedSaleId: id
    }), error: null });
    expect(await restoreLocalEcommerceConfirmation({ ecommerceOrderId: 'order-1' }))
      .toEqual({ success: true, completed: true });
    expect(mocks.state.activeOrders.size).toBe(0);
    expect(mocks.rpc.mock.calls.map(([name]) => name)).not.toContain('ecommerce_complete_pos_conversion');
  });
});

describe('positive legacy reconciliation', () => {
  const remote = { success: true, orderId: 'order-1', conversionStatus: 'completed',
    convertedSaleId: 'ecom-order-1', saleFolio: 'V-test' };
  const key = getEcommerceConversionKey(remote.orderId);
  beforeEach(() => {
    const order = createOrder({ ecommerceCanonicalCheckoutAttemptId: 'checkout-attempt-1' });
    configureState(order);
    const metadata = { ecommerceOrderId: remote.orderId, ecommerceConversionKey: key };
    mocks.getSale.mockResolvedValue({ ...order, status: 'closed', sourceMode: 'cloud_committed',
      metadata, folio: remote.saleFolio, checkoutActorKey: 'admin:device', deviceId: 'device-a' });
    mocks.financialIntent = {
      id: 'intent', idempotencyKey: key, requestHash: 'hash', operationType: 'sale.cashier_inventory',
      requestPayload: { sale: { local_sale_id: order.id, metadata } },
      originDeviceRef: 'device-a', originActorKey: 'admin:device',
      originTenantOpaqueId: 'tenant-a', originTenantDatabaseName: 'lanzo-tenant-a',
      status: 'COMPLETED', lastReceiptStatus: 'COMPLETED', projectionStatus: 'APPLIED',
      responsePayload: { success: true, idempotency_key: key,
        sale: { id: order.id, status: 'closed', metadata, folio: remote.saleFolio } }
    };
    mocks.financialIntents = [mocks.financialIntent];
  });

  const configurePendingReceipt = () => {
    const soldAt = '2026-12-24T19:00:00.000Z';
    const operation = {
      operation_id: 'financial-operation-1',
      operation_type: 'sale.cashier_inventory',
      request_hash: 'hash',
      idempotency_key: key
    };
    const result = {
      success: true,
      idempotency_key: key,
      sale: {
        id: remote.convertedSaleId,
        status: 'closed',
        metadata: { ecommerceOrderId: remote.orderId, ecommerceConversionKey: key },
        folio: remote.saleFolio,
        sold_at: soldAt
      }
    };
    Object.assign(mocks.financialIntent, {
      requestPayload: { sale: {
        local_sale_id: remote.convertedSaleId,
        sold_at: soldAt,
        metadata: { ecommerceOrderId: remote.orderId, ecommerceConversionKey: key }
      } },
      responsePayload: null,
      status: 'PENDING_RECEIPT',
      lastReceiptStatus: 'NOT_FOUND',
      dispatchAttemptCount: 1,
      firstDispatchAt: soldAt,
      lastDispatchAt: soldAt,
      lastProtocolCode: null,
      projectionStatus: 'APPLIED',
      originDeviceRef: 'device-a',
      originActorKey: 'admin:device',
      originTenantOpaqueId: 'tenant-a',
      originTenantDatabaseName: 'lanzo-tenant-a'
    });
    mocks.getReceipt.mockResolvedValue({
      status: 'COMPLETED',
      result,
      cloudSyncEnvelope: { operation }
    });
    mocks.updateSale.mockImplementation(async (id, patch) => {
      if (id === mocks.financialIntent.id) Object.assign(mocks.financialIntent, patch);
      return 1;
    });
    mocks.rpc.mockImplementation(async name => name === 'ecommerce_get_pos_conversion_state'
      ? { data: remoteState({ ...remote, conversionAttemptId: 'attempt-1', conversionKey: key,
        draftId: remote.convertedSaleId, financialOperationId: operation.operation_id }), error: null }
      : { data: { success: true, orderId: remote.orderId, protected: false }, error: null });
    mocks.state.activeOrders.get(remote.convertedSaleId).ecommerceConversionStatus = ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING;
  };

  it.each(['retry confirmation', 'verify FIN01'])('%s uses the positive remote receipt-only recovery', async route => {
    configurePendingReceipt();

    const result = route === 'retry confirmation'
      ? await retryEcommerceConversionConfirmation({ orderId: remote.convertedSaleId })
      : await recoverEcommercePosConversion({ orderId: remote.convertedSaleId });

    expect(result).toMatchObject({ success: true, removed: true });
    expect(mocks.getReceipt).toHaveBeenCalledOnce();
    expect(mocks.recoverFinancialIntent).not.toHaveBeenCalled();
    expect(mocks.rpc.mock.calls.map(([name]) => name)).not.toContain('pos_execute_financial_operation_v2');
    expect(mocks.state.activeOrders.has(remote.convertedSaleId)).toBe(false);
  });

  it('does not report a rejected legacy removal as completed', async () => {
    mocks.removeEcommerceDraftLocal.mockReturnValueOnce({ success: false });
    const orderId = remote.convertedSaleId;
    const result = await finalizeEcommerceConversionLocally({ orderId, saleId: orderId, confirmation: remote });
    expect(mocks.removeEcommerceDraftLocal).toHaveBeenCalledOnce();
    expect(mocks.state.activeOrders.has(orderId)).toBe(true);
    expect(result.success).toBe(false);
  });

  it('distinguishes absent evidence from a durable review outside Zustand', async () => {
    mocks.state.activeOrders.clear();
    expect(await finalizeReconciledEcommerceSale(remote)).toMatchObject({
      success: false, removed: false, code: 'ECOMMERCE_LOCAL_FINALIZATION_PENDING'
    });
    mocks.getSale.mockResolvedValue(undefined);
    mocks.financialIntents = [];
    mocks.financialIntent = null;
    expect(await finalizeReconciledEcommerceSale(remote)).toMatchObject({
      success: false, removed: false, code: 'ECOMMERCE_LOCAL_NOT_PRESENT'
    });
    mocks.owners.mockReturnValueOnce([{ orderId: remote.convertedSaleId }]);
    expect((await finalizeReconciledEcommerceSale(remote)).code).toBe('ECOMMERCE_LOCAL_FINALIZATION_PENDING');
    expect(mocks.updateSale).not.toHaveBeenCalled();
    expect(mocks.removeEcommerceDraftLocal).not.toHaveBeenCalled();
  });

  it('preserves a checkout already replaced in Zustand before the call', async () => {
    const previous = mocks.state.activeOrders.get(remote.convertedSaleId);
    const replacement = { ...previous, checkoutAttemptId: 'new', ecommerceCanonicalCheckoutAttemptId: 'new' };
    mocks.state.activeOrders.set(previous.id, replacement);
    expect((await finalizeReconciledEcommerceSale(remote)).success).toBe(false);
    expect(mocks.state.activeOrders.get(previous.id)).toBe(replacement);
    expect(mocks.updateSale).not.toHaveBeenCalled();
  });

  it('accepts legacy receipts without an operation UUID and equivalent UTC timestamps', async () => {
    const row = await mocks.getSale();
    mocks.getSale.mockResolvedValue({ ...row, checkoutSaleTimestamp: '2026-07-11T20:00:00Z' });
    mocks.financialIntent.requestPayload.sale.sold_at = '2026-07-11T20:00:00.000Z';
    mocks.financialIntent.responsePayload.sale.sold_at = '2026-07-11T20:00:00+00:00';
    expect(await finalizeReconciledEcommerceSale({ ...remote, financialOperationId: 'server-id' }))
      .toMatchObject({ success: true, removed: true });
  });

  it('rejects a conflicting FIN01 operation in the original receipt', async () => {
    mocks.financialIntent.responsePayload.cloudSyncEnvelope = { operation: { operation_id: 'another-operation' } };
    expect((await finalizeReconciledEcommerceSale({ ...remote, financialOperationId: 'expected' })).success).toBe(false);
    expect(mocks.updateSale).not.toHaveBeenCalled();
  });

  it.each([
    { checkoutFinancialIntentId: 'other' },
    { checkoutFinancialIdempotencyKey: 'other' },
    { ecommerceCheckoutLockAttemptId: 'other' },
    { checkoutSaleTimestamp: '2026-07-11T20:15:00Z' }
  ])('rejects a checkout replaced before recovery even if both local copies agree %j', async patch => {
    const row = await mocks.getSale();
    const replacement = { ...patch, checkoutAttemptId: 'replacement', ecommerceCanonicalCheckoutAttemptId: 'replacement' };
    mocks.state.activeOrders.set(row.id, { ...mocks.order, ...replacement });
    mocks.getSale.mockResolvedValue({ ...row, ...replacement });
    mocks.financialIntent.requestPayload.sale.sold_at = '2026-07-11T20:00:00Z';
    mocks.financialIntent.responsePayload.sale.sold_at = '2026-07-11T20:00:00.000+00:00';
    expect((await finalizeReconciledEcommerceSale(remote)).success).toBe(false);
    expect(mocks.updateSale).not.toHaveBeenCalled();
    expect(mocks.removeEcommerceDraftLocal).not.toHaveBeenCalled();
  });

  it.each([
    { originDeviceRef: 'other' }, { originTenantOpaqueId: 'other' }, { originActorKey: 'other' },
    { status: 'PENDING_RECEIPT' }, { responsePayload: null }, { recoveryLeaseId: 'busy' }
  ])('preserves protected state for %j', async patch => {
    Object.assign(mocks.financialIntent, patch);
    expect((await finalizeReconciledEcommerceSale(remote)).success).toBe(false);
    expect(mocks.removeEcommerceDraftLocal).not.toHaveBeenCalled();
    expect(mocks.updateSale).not.toHaveBeenCalled();
    expect(mocks.project).not.toHaveBeenCalled();
  });

  it('rejects a different attempt, an active writer and conflicting intent evidence', async () => {
    expect((await finalizeReconciledEcommerceSale({ ...remote, conversionAttemptId: 'other' })).success).toBe(false);
    mocks.operations.mockReturnValueOnce([{ label: 'sales.processSale', tenantOpaqueId: 'tenant-a' }]);
    expect((await finalizeReconciledEcommerceSale(remote)).success).toBe(false);
    mocks.financialIntents.push({ ...mocks.financialIntent, id: 'second' });
    expect((await finalizeReconciledEcommerceSale(remote)).success).toBe(false);
    expect(mocks.removeEcommerceDraftLocal).not.toHaveBeenCalled();
  });

  it('keeps a completed local tab when remote conversion or removal is unverified', async () => {
    const orderId = remote.convertedSaleId;
    mocks.state.activeOrders.get(orderId).ecommerceConversionStatus = 'completed';
    expect((await recoverEcommercePosConversion({ orderId })).success).toBe(false);
    expect(mocks.removeEcommerceDraftLocal).not.toHaveBeenCalled();
    mocks.rpc.mockResolvedValueOnce({ data: { ...remoteState(), ...remote }, error: null });
    mocks.removeEcommerceDraftLocal.mockReturnValueOnce({ success: false });
    expect((await recoverEcommercePosConversion({ orderId })).success).toBe(false);
    expect(mocks.removeEcommerceDraftLocal).toHaveBeenCalledOnce();
    expect(mocks.state.activeOrders.has(orderId)).toBe(true);
  });

  it('does not remove a replaced checkout during the durable read', async () => {
    mocks.getSale.mockImplementationOnce(async () => {
      const original = mocks.state.activeOrders.get(remote.convertedSaleId);
      mocks.state.activeOrders.set(original.id, { ...original, ecommerceConversionAttemptId: 'new-attempt' });
      return { ...original, checkoutActorKey: 'admin:device', deviceId: 'device-a',
        status: 'closed', sourceMode: 'cloud_committed', metadata: { ecommerceConversionKey: key }, folio: remote.saleFolio };
    });
    expect((await finalizeReconciledEcommerceSale(remote)).success).toBe(false);
    expect(mocks.updateSale).not.toHaveBeenCalled();
    expect(mocks.removeEcommerceDraftLocal).not.toHaveBeenCalled();
  });

  it('only projects the existing receipt and checks actual removal and ownership', async () => {
    mocks.financialIntent.projectionStatus = 'PENDING';
    expect(await finalizeReconciledEcommerceSale(remote)).toMatchObject({ success: false, code: 'ECOMMERCE_CLOUD_PROJECTION_PENDING' });
    mocks.project.mockImplementationOnce(async () => { mocks.financialIntent.projectionStatus = 'APPLIED'; });
    mocks.removeEcommerceDraftLocal.mockReturnValueOnce({ success: true });
    expect((await finalizeReconciledEcommerceSale(remote)).success).toBe(false);
    expect(await finalizeReconciledEcommerceSale(remote)).toMatchObject({ success: true, removed: true });
    expect(mocks.refreshOwnership).toHaveBeenCalledOnce();
    expect(mocks.recoverFinancialIntent).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('passes the acquired lease to the ecommerce projector when the reread carries a replacement lease', async () => {
    mocks.financialIntent.projectionStatus = 'PENDING';
    mocks.financialIntent.recoveryLeaseId = null;
    mocks.project.mockImplementationOnce(async ({ project }) => {
      const result = await project({
        intent: { ...mocks.financialIntent, recoveryLeaseId: 'replacement-lease' },
        actorHandle: mocks.actorHandle,
        recoveryLeaseId: 'acquired-lease'
      });
      mocks.financialIntent.projectionStatus = 'APPLIED';
      return result;
    });
    mocks.applyProjection.mockResolvedValue({ projected: true });

    await expect(finalizeReconciledEcommerceSale(remote)).resolves.toMatchObject({ success: true, removed: true });

    expect(mocks.applyProjection).toHaveBeenCalledWith(expect.objectContaining({
      projectionLease: expect.objectContaining({
        intentId: 'intent',
        leaseId: 'acquired-lease'
      })
    }));
    expect(mocks.applyProjection.mock.calls[0][0].projectionLease.leaseId).not.toBe('replacement-lease');
    expect(mocks.removeEcommerceDraftLocal).toHaveBeenCalledOnce();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});
