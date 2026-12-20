// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { grantTestActor } from '../../../services/auth/__tests__/actorAccessTestHarness';

const mocks = vi.hoisted(() => {
  const state = {
    currentOrderId: 'ecom-order-a',
    activeOrders: new Map(),
    updateOrder: vi.fn((orderId, patch) => {
      const order = state.activeOrders.get(orderId);
      if (!order) return;
      state.activeOrders.set(orderId, { ...order, ...patch });
    })
  };

  return {
    state,
    createAttemptId: vi.fn(),
    recoverConversion: vi.fn(),
    getRemoteState: vi.fn(),
    findSale: vi.fn(),
    revalidateInventory: vi.fn(),
    cancelRemote: vi.fn(),
    persistMetadata: vi.fn().mockResolvedValue(true),
    completeConversion: vi.fn(),
    finalizeConversion: vi.fn(),
    updateConversion: vi.fn((orderId, status, values = {}) => {
      state.updateOrder(orderId, {
        ecommerceConversionStatus: status,
        ...values
      });
      return state.activeOrders.get(orderId);
    }),
    showMessage: vi.fn(),
    lockOrderForCheckout: vi.fn(),
    beginRemoteConversion: vi.fn()
  };
});

afterEach(() => {
  cleanup();
});

vi.mock('../useActiveOrders', () => ({
  useActiveOrders: {
    getState: () => mocks.state,
    setState: (updates) => Object.assign(mocks.state, updates)
  }
}));

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: {
    getState: () => ({
      licenseDetails: { license_key: 'license-1' },
      currentDeviceRole: 'admin',
      currentStaffUser: null
    })
  }
}));

vi.mock('../../../services/utils', () => ({
  showMessageModal: (...args) => mocks.showMessage(...args)
}));

vi.mock('../../../services/salesCloud/salesCloudCashierService', () => ({
  salesCloudCashierService: {
    shouldUseCloudCashierSale: vi.fn()
  }
}));

vi.mock('../../../services/ecommerce/ecommercePosConversionService', () => ({
  ECOMMERCE_SALE_READ_FAILED: 'ECOMMERCE_SALE_READ_FAILED',
  ECOMMERCE_SALE_VERIFICATION_PENDING: 'ECOMMERCE_SALE_VERIFICATION_PENDING',
  cancelEcommercePosConversionRemote: (...args) => mocks.cancelRemote(...args),
  completeEcommercePosConversionRemote: (...args) => mocks.completeConversion(...args),
  finalizeEcommerceConversionLocally: (...args) => mocks.finalizeConversion(...args),
  findEcommerceSale: (...args) => mocks.findSale(...args),
  getEcommerceActorIdentity: vi.fn(() => 'admin:device'),
  getEcommerceClaimIdentity: vi.fn(() => 'claim-1'),
  getEcommercePosConversionRemoteState: (...args) => mocks.getRemoteState(...args),
  persistEcommerceCheckoutMetadata: (...args) => mocks.persistMetadata(...args),
  recoverEcommercePosConversion: (...args) => mocks.recoverConversion(...args),
  updateEcommerceConversionState: (...args) => mocks.updateConversion(...args)
}));

vi.mock('../../../services/ecommerce/ecommercePosConversionState', () => ({
  getEcommerceActorIdentity: vi.fn(() => 'admin:device'),
  getEcommerceClaimIdentity: vi.fn(() => 'claim-1'),
  updateEcommerceConversionState: (...args) => mocks.updateConversion(...args)
}));

vi.mock('../../../services/ecommerce/ecommercePosDraftService', () => ({
  canPrepareEcommercePosDraft: vi.fn(() => true),
  getEcommercePosContextIdentity: vi.fn(() => 'context-1')
}));

vi.mock('../../../services/ecommerce/ecommercePosInventoryResolution', () => ({
  ECOMMERCE_INVENTORY_STALE_RESPONSE: 'STALE_RESPONSE',
  revalidateEcommerceDraftInventory: (...args) => mocks.revalidateInventory(...args)
}));

import {
  buildEcommerceCheckoutSnapshot,
  ECOMMERCE_CONVERSION_STATUS
} from '../../../services/ecommerce/ecommercePosCheckoutConversion';
import { ecommercePosActiveOrderGuardsInternals } from '../../../services/ecommerce/installEcommercePosActiveOrderGuards';
import { localTenantAccessController } from '../../../services/tenant/localTenantPolicy';
import { ecommerceCheckoutInitiationSingleFlightInternals } from '../ecommerceCheckoutInitiationSingleFlight';
import { ecommercePosCheckoutGateInternals } from '../useEcommercePosCheckoutGateRuntime';
import { useEcommercePosCheckoutGate } from '../useEcommercePosCheckoutGate';
import { useEcommercePosCheckoutSingleFlight } from '../useEcommercePosCheckoutSingleFlight';

const createDeferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

const buildReadyOrder = (id = 'ecom-order-a', patch = {}) => ({
  id,
  origin: 'ecommerce',
  items: [{
    id: 'product-1',
    quantity: 1,
    price: 100,
    ecommerceSnapshotPrice: 100,
    needsInventoryResolution: false,
    inventoryResolution: {
      status: 'resolved',
      mode: 'stock',
      requiredInventoryQuantity: 1
    }
  }],
  revision: 1,
  updatedAt: '2026-07-12T05:00:00.000Z',
  ecommerceOrderId: `online-${id}`,
  ecommerceOrderCode: id === 'ecom-order-a' ? 'WEB-A' : 'WEB-B',
  ecommerceLicenseIdentity: 'context-1',
  ecommerceDraftStatus: 'prepared',
  ecommerceClaimToken: `claim-${id}`,
  ecommerceInventoryStatus: 'ready',
  ecommerceInventoryResolvedAt: '2026-07-12T05:00:00.000Z',
  ecommerceInventoryResolutionVersion: 1,
  ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.IDLE,
  ecommerceCheckoutInitiationStatus: null,
  ecommerceRemoteConversionStatus: 'idle',
  ecommerceConvertedSaleId: null,
  isLockedForCheckout: false,
  expectedSubtotal: 100,
  expectedDeliveryFee: 0,
  expectedDiscountTotal: 0,
  expectedTaxTotal: 0,
  expectedTotal: 100,
  currency: 'MXN',
  ...patch
});

beforeEach(() => {
  vi.clearAllMocks();
  ecommerceCheckoutInitiationSingleFlightInternals.resetEcommerceCheckoutInitiations();
  ecommercePosActiveOrderGuardsInternals.resetForTests();
  localTenantAccessController.reset();
  mocks.state.currentOrderId = 'ecom-order-a';
  mocks.state.activeOrders = new Map([
    ['ecom-order-a', buildReadyOrder('ecom-order-a')]
  ]);
  Object.assign(mocks.state, {
    updateOrderItems: vi.fn(),
    saveOrderAsOpen: vi.fn(),
    pauseOrder: vi.fn(),
    closeOrder: vi.fn(),
    lockOrderForCheckout: vi.fn(),
    unlockOrder: vi.fn(),
    removeOrder: vi.fn()
  });
  mocks.createAttemptId.mockReturnValue('attempt-a');
  vi.stubGlobal('crypto', { randomUUID: mocks.createAttemptId });
  mocks.recoverConversion.mockResolvedValue({ success: true });
  mocks.getRemoteState.mockImplementation(async ({ order }) => ({
    success: true,
    remoteContractVersion: 2,
    draftStatus: 'prepared',
    draftId: order.id,
    claimOwned: true,
    claimValid: true,
    conversionStatus: 'idle',
    conversionOwned: false,
    conversionAttemptId: null,
    reservedSaleId: null,
    convertedSaleId: null
  }));
  mocks.findSale.mockResolvedValue(null);
  mocks.cancelRemote.mockResolvedValue({ success: true });
});

describe('ecommerce checkout gate single-flight integration', () => {
  it('blocks before canonical checkout when a locked tenant prevents real guard installation', async () => {
    localTenantAccessController.enable('qa_tenant_locked');
    const checkout = { handleInitiateCheckout: vi.fn() };
    const ordinaryCheckoutLock = mocks.state.lockOrderForCheckout;
    const { result } = renderHook(() => useEcommercePosCheckoutGate({ checkout }));

    let response;
    await act(async () => {
      response = await result.current.handleInitiateCheckout({
        expectedOrderId: 'ecom-order-a',
        expectedOrigin: 'ecommerce'
      });
    });

    expect(response).toMatchObject({ success: false, code: 'ECOMMERCE_POS_GUARDS_NOT_READY' });
    expect(response.diagnostic).toMatchObject({
      phase: 'checkout_guard_installation',
      classification: 'protection_not_installed',
      failedFields: ['ecommercePosActiveOrderGuards']
    });
    expect(mocks.state.lockOrderForCheckout).toBe(ordinaryCheckoutLock);
    expect(checkout.handleInitiateCheckout).not.toHaveBeenCalled();
    expect(mocks.recoverConversion).not.toHaveBeenCalled();
    expect(mocks.getRemoteState).not.toHaveBeenCalled();
    expect(mocks.beginRemoteConversion).not.toHaveBeenCalled();
    expect(mocks.updateConversion).toHaveBeenCalledWith(
      'ecom-order-a',
      ECOMMERCE_CONVERSION_STATUS.IDLE,
      expect.objectContaining({
        ecommerceCheckoutGateCode: 'ECOMMERCE_POS_GUARDS_NOT_READY',
        ecommerceCheckoutDiagnostic: response.diagnostic
      })
    );
    expect(mocks.showMessage).toHaveBeenCalledWith(expect.stringContaining('protecciones'), null, { type: 'warning' });
  });

  it('preserves an indeterminate conversion lifecycle when guard installation is blocked', async () => {
    const conversionError = { code: 'FIN01_RESULT_UNKNOWN', message: 'Verifica el recibo antes de continuar.' };
    mocks.state.activeOrders.set('ecom-order-a', buildReadyOrder('ecom-order-a', {
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommerceConversionError: conversionError
    }));
    localTenantAccessController.enable('qa_tenant_locked');
    const checkout = { handleInitiateCheckout: vi.fn() };
    const { result } = renderHook(() => useEcommercePosCheckoutGate({ checkout }));

    await act(async () => {
      await result.current.handleInitiateCheckout();
    });

    expect(mocks.updateConversion).toHaveBeenCalledWith(
      'ecom-order-a',
      ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      expect.not.objectContaining({ ecommerceConversionError: expect.anything() })
    );
    expect(mocks.state.activeOrders.get('ecom-order-a')).toMatchObject({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommerceConversionError: conversionError,
      ecommerceCheckoutGateCode: 'ECOMMERCE_POS_GUARDS_NOT_READY'
    });
    expect(mocks.recoverConversion).not.toHaveBeenCalled();
    expect(checkout.handleInitiateCheckout).not.toHaveBeenCalled();
  });

  it('runs attempt creation, recovery, lock and reservation only once for twenty rapid clicks', async () => {
    const deferred = createDeferred();
    const checkoutResult = {
      success: true,
      modalOpened: true,
      orderId: 'ecom-order-a',
      checkoutAttemptId: 'canonical-attempt-a',
      origin: 'ecommerce'
    };
    const canonicalCheckout = {
      handleInitiateCheckout: vi.fn(async (options) => {
        mocks.lockOrderForCheckout();
        mocks.beginRemoteConversion();
        const order = mocks.state.activeOrders.get(options.expectedOrderId);
        mocks.state.updateOrder(options.expectedOrderId, {
          isLockedForCheckout: true,
          ecommerceCheckoutLockAttemptId: order.ecommerceConversionAttemptId,
          ecommerceCheckoutLockActorIdentity: order.ecommerceConversionActorIdentity,
          ecommerceRemoteConversionStatus: 'reserved'
        });
        return deferred.promise;
      })
    };

    const { result } = renderHook(() => {
      const gatedCheckout = useEcommercePosCheckoutGate({ checkout: canonicalCheckout });
      return useEcommercePosCheckoutSingleFlight({ checkout: gatedCheckout });
    });

    let calls;
    act(() => {
      calls = Array.from({ length: 20 }, () => result.current.handleInitiateCheckout());
    });

    expect(calls.every((promise) => promise === calls[0])).toBe(true);
    expect(
      mocks.state.activeOrders.get('ecom-order-a').ecommerceCheckoutInitiationStatus
    ).toBe('starting');

    await waitFor(() => {
      expect(canonicalCheckout.handleInitiateCheckout).toHaveBeenCalledTimes(1);
    });

    expect(canonicalCheckout.handleInitiateCheckout).toHaveBeenCalledWith({
      expectedOrderId: 'ecom-order-a',
      expectedOrigin: 'ecommerce'
    });
    expect(mocks.createAttemptId).toHaveBeenCalledTimes(1);
    expect(mocks.recoverConversion).toHaveBeenCalledTimes(1);
    expect(mocks.getRemoteState).toHaveBeenCalledTimes(1);
    expect(mocks.findSale).toHaveBeenCalledTimes(1);
    expect(mocks.lockOrderForCheckout).toHaveBeenCalledTimes(1);
    expect(mocks.beginRemoteConversion).toHaveBeenCalledTimes(1);
    expect(mocks.showMessage).not.toHaveBeenCalled();

    await act(async () => {
      deferred.resolve(checkoutResult);
      await expect(Promise.all(calls)).resolves.toEqual(
        Array.from({ length: 20 }, () => checkoutResult)
      );
    });

    const finalOrder = mocks.state.activeOrders.get('ecom-order-a');
    expect(finalOrder.ecommerceConversionAttemptId).toBe('attempt-a');
    expect(finalOrder.ecommerceCheckoutLockAttemptId).toBe('attempt-a');
    expect(finalOrder.ecommerceCanonicalCheckoutAttemptId).toBe('canonical-attempt-a');
    expect(finalOrder.ecommerceConversionStatus).toBe(ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING);
    expect(finalOrder.ecommerceCheckoutInitiationStatus).toBeNull();
  });

  it('shares rapid payment confirmations for one ecommerce checkout attempt', async () => {
    grantTestActor({ actorType: 'admin', actorId: 'device', permissions: ['pos'] });
    const order = buildReadyOrder('ecom-order-a', {
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.IDLE,
      ecommerceConversionAttemptId: 'ecommerce-attempt-a',
      ecommerceConversionActorIdentity: 'admin:device',
      ecommerceCheckoutLockAttemptId: 'ecommerce-attempt-a',
      ecommerceCheckoutLockActorIdentity: 'admin:device',
      ecommerceCanonicalCheckoutAttemptId: 'checkout-attempt-a',
      ecommerceRemoteConversionStatus: 'reserved',
      isLockedForCheckout: true
    });
    const snapshotResult = buildEcommerceCheckoutSnapshot(order, {
      contextIdentity: 'context-1',
      permissionsAllowed: true,
      claimOwned: true,
      cloudPreparationAuthorized: true,
      remoteContractVersion: 2,
      actorIdentity: 'admin:device',
      claimIdentity: 'claim-1'
    });
    expect(snapshotResult.eligible).toBe(true);
    order.ecommerceCheckoutSnapshot = snapshotResult.snapshot;
    order.ecommerceConversionStatus = ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING;
    mocks.state.activeOrders = new Map([[order.id, order]]);
    mocks.state.currentOrderId = order.id;

    const remoteRead = createDeferred();
    mocks.getRemoteState.mockReturnValue(remoteRead.promise);
    mocks.findSale.mockResolvedValue(null);
    mocks.revalidateInventory.mockResolvedValue({ success: true });
    mocks.persistMetadata.mockResolvedValue(true);
    mocks.completeConversion.mockResolvedValue({ success: true });
    mocks.finalizeConversion.mockResolvedValue({ success: true });
    const checkout = {
      preparePaymentCashSession: vi.fn().mockResolvedValue({ success: true, required: true }),
      handleProcessOrder: vi.fn().mockResolvedValue({ success: true, saleId: order.id })
    };
    const { result } = renderHook(() => {
      const gatedCheckout = useEcommercePosCheckoutGate({ checkout });
      return useEcommercePosCheckoutSingleFlight({ checkout: gatedCheckout });
    });
    const owner = {
      expectedOrderId: order.id,
      expectedCheckoutAttemptId: order.ecommerceCanonicalCheckoutAttemptId
    };

    let first;
    let second;
    act(() => {
      first = result.current.handleProcessOrder({ paymentMethod: 'cash', amountPaid: 100 }, owner);
      second = result.current.handleProcessOrder({ paymentMethod: 'cash', amountPaid: 100 }, owner);
    });

    expect(second).toBe(first);
    await waitFor(() => expect(mocks.getRemoteState).toHaveBeenCalledOnce());
    remoteRead.resolve({
      success: true,
      remoteContractVersion: 2,
      draftStatus: 'prepared',
      draftId: order.id,
      claimOwned: true,
      claimValid: true,
      conversionStatus: 'reserved',
      conversionOwned: true,
      conversionAttemptId: order.ecommerceConversionAttemptId,
      reservedSaleId: order.id,
      conversionKey: snapshotResult.snapshot.ecommerceConversionKey,
      convertedSaleId: null
    });
    let paymentResult;
    await act(async () => { paymentResult = await first; });
    expect(paymentResult).toMatchObject({ success: true, saleId: order.id });
    expect(checkout.preparePaymentCashSession).toHaveBeenCalledOnce();
    expect(checkout.handleProcessOrder).toHaveBeenCalledOnce();
  });

  it('aborts A before canonical checkout when recovery resolves after selection changes to B', async () => {
    const recovery = createDeferred();
    const orderA = buildReadyOrder('ecom-order-a');
    const orderB = buildReadyOrder('ecom-order-b');
    mocks.state.activeOrders = new Map([
      [orderA.id, orderA],
      [orderB.id, orderB]
    ]);
    mocks.state.currentOrderId = orderA.id;
    mocks.recoverConversion.mockReturnValueOnce(recovery.promise);

    const canonicalCheckout = {
      handleInitiateCheckout: vi.fn()
    };
    const { result } = renderHook(() => useEcommercePosCheckoutGate({
      checkout: canonicalCheckout
    }));

    let initiation;
    act(() => {
      initiation = result.current.handleInitiateCheckout({
        expectedOrderId: orderA.id,
        expectedOrigin: 'ecommerce'
      });
    });

    await waitFor(() => expect(mocks.recoverConversion).toHaveBeenCalledWith({
      orderId: orderA.id
    }));
    mocks.state.currentOrderId = orderB.id;
    recovery.resolve({ success: true });

    await expect(initiation).resolves.toMatchObject({
      success: false,
      aborted: true,
      targetChanged: true,
      code: 'ECOMMERCE_CHECKOUT_TARGET_CHANGED'
    });
    expect(canonicalCheckout.handleInitiateCheckout).not.toHaveBeenCalled();
    expect(mocks.lockOrderForCheckout).not.toHaveBeenCalled();
    expect(mocks.beginRemoteConversion).not.toHaveBeenCalled();
    expect(mocks.showMessage).not.toHaveBeenCalled();
    expect(mocks.state.activeOrders.get(orderA.id).ecommerceConversionStatus)
      .toBe(ECOMMERCE_CONVERSION_STATUS.IDLE);
    expect(mocks.state.activeOrders.get(orderB.id)).toEqual(orderB);
  });

  it('treats a missing order and a missing attempt id as non-owners', () => {
    expect(ecommercePosCheckoutGateInternals.isAttemptOwner('missing-order', 'attempt-a')).toBe(false);
    expect(ecommercePosCheckoutGateInternals.isAttemptOwner('ecom-order-a', null)).toBe(false);
  });

  it('lets remote cleanup for disappeared A finish without closing or modifying B', async () => {
    const cancellation = createDeferred();
    const closeCanonicalCheckout = vi.fn();
    const orderA = buildReadyOrder('ecom-order-a', {
      ecommerceConversionAttemptId: 'attempt-a',
      ecommerceConversionActorIdentity: 'admin:device',
      ecommerceCheckoutLockAttemptId: 'attempt-a',
      ecommerceCheckoutLockActorIdentity: 'admin:device',
      ecommerceCanonicalCheckoutAttemptId: 'canonical-attempt-a',
      ecommerceCheckoutSnapshot: {
        ecommerceConversionKey: 'conversion-key-a'
      },
      ecommerceRemoteConversionStatus: 'reserved',
      isLockedForCheckout: true
    });
    const orderB = buildReadyOrder('ecom-order-b', {
      ecommerceConversionAttemptId: 'attempt-b',
      ecommerceConversionActorIdentity: 'staff:device',
      ecommerceCheckoutLockAttemptId: 'attempt-b',
      ecommerceCheckoutLockActorIdentity: 'staff:device',
      ecommerceCanonicalCheckoutAttemptId: 'canonical-attempt-b',
      ecommerceCheckoutSnapshot: {
        ecommerceConversionKey: 'conversion-key-b'
      },
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      isLockedForCheckout: true
    });
    mocks.state.activeOrders = new Map([[orderA.id, orderA]]);
    mocks.state.currentOrderId = orderA.id;
    mocks.cancelRemote.mockReturnValueOnce(cancellation.promise);

    const staleCleanup = ecommercePosCheckoutGateInternals.failBeforeSale({
      orderId: orderA.id,
      code: 'ATTEMPT_A_FAILED',
      message: 'El intento A falló.',
      closeCanonicalCheckout,
      expectedCheckoutAttemptId: 'canonical-attempt-a',
      releaseRemoteReservation: true,
      releaseReason: 'attempt_a_failed',
      ownedAttemptId: 'attempt-a',
      conversionContext: ecommercePosCheckoutGateInternals.buildConversionContext({
        order: orderA,
        attemptId: 'attempt-a',
        actorIdentity: 'admin:device'
      })
    });

    await waitFor(() => expect(mocks.cancelRemote).toHaveBeenCalledTimes(1));

    mocks.state.activeOrders.delete(orderA.id);
    mocks.state.activeOrders.set(orderB.id, orderB);
    mocks.state.currentOrderId = orderB.id;

    cancellation.resolve({ success: true });
    await expect(staleCleanup).resolves.toMatchObject({
      ignored: true,
      staleAttempt: true,
      code: 'ECOMMERCE_STALE_CHECKOUT_ATTEMPT'
    });

    expect(closeCanonicalCheckout).not.toHaveBeenCalled();
    expect(mocks.updateConversion).not.toHaveBeenCalled();
    expect(mocks.showMessage).not.toHaveBeenCalled();
    expect(mocks.state.activeOrders.get(orderB.id)).toEqual(orderB);
  });
});
