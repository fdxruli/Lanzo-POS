import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const state = {
    currentOrderId: 'ecom-order-1',
    activeOrders: new Map()
  };
  return {
    updateConversion: vi.fn((orderId, status, values = {}) => {
      const order = state.activeOrders.get(orderId);
      if (!order) return null;
      state.activeOrders.set(orderId, { ...order, ecommerceConversionStatus: status, ...values });
      return state.activeOrders.get(orderId);
    }),
    showMessage: vi.fn(),
    completeConversion: vi.fn(),
    finalizeConversion: vi.fn(),
    findSale: vi.fn(),
    getRemoteState: vi.fn(),
    persistMetadata: vi.fn(),
    rollbackPaymentConfirmation: vi.fn(),
    revalidateInventory: vi.fn(),
    shouldUseCloudCashierSale: vi.fn(),
    authoritySnapshot: { dataAuthority: 'cloud', scope: { licenseKey: 'license-1', tenant: 'tenant-1' } },
    assertCashierOperationContextCurrent: vi.fn(),
    state
  };
});

vi.mock('../useActiveOrders', () => ({
  useActiveOrders: {
    getState: () => mocks.state
  }
}));

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: { getState: () => ({
    licenseDetails: { license_key: 'license-1' },
    currentDeviceRole: 'admin',
    currentStaffUser: null
  }) }
}));

vi.mock('../../../services/utils', () => ({
  showMessageModal: (...args) => mocks.showMessage(...args)
}));

vi.mock('../../../services/salesCloud/salesCloudCashierService', () => ({
  salesCloudCashierService: {
    shouldUseCloudCashierSale: (...args) => mocks.shouldUseCloudCashierSale(...args),
    captureCashierAuthoritySnapshot: () => mocks.authoritySnapshot,
    assertCashierOperationContextCurrent: (...args) => mocks.assertCashierOperationContextCurrent(...args)
  }
}));
vi.mock('../../../services/auth/actorRuntimeController', () => ({
  actorRuntimeController: {
    capture: () => ({
      actorKey: 'admin:device',
      sessionId: 'session-1',
      generation: 1,
      tenant: { opaqueId: 'tenant-1', databaseName: 'tenant-1', generation: 1 },
      assertCurrent: vi.fn()
    })
  }
}));

vi.mock('../../../services/ecommerce/ecommercePosConversionService', () => ({
  ECOMMERCE_SALE_READ_FAILED: 'ECOMMERCE_SALE_READ_FAILED',
  ECOMMERCE_SALE_VERIFICATION_PENDING: 'ECOMMERCE_SALE_VERIFICATION_PENDING',
  cancelEcommercePosConversionRemote: vi.fn(),
  completeEcommercePosConversionRemote: (...args) => mocks.completeConversion(...args),
  finalizeEcommerceConversionLocally: (...args) => mocks.finalizeConversion(...args),
  findEcommerceSale: (...args) => mocks.findSale(...args),
  getEcommerceActorIdentity: vi.fn(() => 'admin:device'),
  getEcommerceClaimIdentity: vi.fn(() => 'claim-1'),
  getEcommercePosConversionRemoteState: (...args) => mocks.getRemoteState(...args),
  persistEcommerceCheckoutMetadata: (...args) => mocks.persistMetadata(...args),
  recoverEcommercePosConversion: vi.fn(),
  updateEcommerceConversionState: (...args) => mocks.updateConversion(...args)
}));

vi.mock('../../../services/ecommerce/ecommercePosPaymentConfirmationRecovery', () => ({
  rollbackEcommercePaymentConfirmationBeforeDispatch: (...args) => mocks.rollbackPaymentConfirmation(...args)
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

import { buildEcommerceCheckoutSnapshot, ECOMMERCE_CONVERSION_STATUS } from '../../../services/ecommerce/ecommercePosCheckoutConversion';
import { createEcommercePosCheckoutGate, ecommercePosCheckoutGateInternals } from '../useEcommercePosCheckoutGateRuntime';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.state.currentOrderId = 'ecom-order-1';
  mocks.state.activeOrders = new Map([[
    'ecom-order-1',
    {
      id: 'ecom-order-1',
      origin: 'ecommerce',
      ecommerceConversionAttemptId: 'attempt-1'
    }
  ]]);
});

const buildPreparedEcommerceOrder = (orderId = 'ecom-order-1') => {
  const order = {
    id: orderId,
    origin: 'ecommerce',
    items: [{
      id: 'product-1', lineId: 'line-1', ecommerceOrderItemId: 'order-item-1',
      quantity: 1, price: 100, ecommerceSnapshotPrice: 100,
      needsInventoryResolution: false,
      inventoryResolution: { status: 'resolved', mode: 'stock', requiredInventoryQuantity: 1 }
    }],
    revision: 1,
    updatedAt: '2026-07-12T05:00:00.000Z',
    ecommerceOrderId: `online-${orderId}`,
    ecommerceOrderCode: 'WEB-1',
    ecommerceLicenseIdentity: 'context-1',
    ecommerceDraftStatus: 'prepared',
    ecommerceClaimToken: 'claim-1',
    ecommerceInventoryStatus: 'ready',
    ecommerceInventoryResolvedAt: '2026-07-12T05:00:00.000Z',
    ecommerceInventoryResolutionVersion: 1,
    ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.IDLE,
    ecommerceConversionAttemptId: 'attempt-1',
    ecommerceConversionActorIdentity: 'admin:device',
    ecommerceCheckoutLockAttemptId: 'attempt-1',
    ecommerceCheckoutLockActorIdentity: 'admin:device',
    ecommerceCanonicalCheckoutAttemptId: 'checkout-attempt-1',
    ecommerceCheckoutLifecycleVersion: 1,
    ecommerceRemoteConversionStatus: 'reserved',
    isLockedForCheckout: true,
    expectedSubtotal: 100,
    expectedDeliveryFee: 0,
    expectedDiscountTotal: 0,
    expectedTaxTotal: 0,
    expectedTotal: 100,
    currency: 'MXN'
  };
  const snapshotResult = buildEcommerceCheckoutSnapshot(order, {
    contextIdentity: 'context-1',
    permissionsAllowed: true,
    claimOwned: true,
    cloudPreparationAuthorized: true,
    remoteContractVersion: 2,
    actorIdentity: 'admin:device',
    claimIdentity: 'claim-1'
  });
  order.ecommerceCheckoutSnapshot = snapshotResult.snapshot;
  order.ecommerceConversionStatus = ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING;
  return { order, snapshot: snapshotResult.snapshot };
};

const configureReadyConversion = ({ order, snapshot }) => {
  mocks.state.activeOrders = new Map([[order.id, order]]);
  mocks.state.currentOrderId = order.id;
  mocks.getRemoteState.mockResolvedValue({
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
    conversionKey: snapshot.ecommerceConversionKey,
    convertedSaleId: null
  });
  mocks.findSale.mockResolvedValue(null);
  mocks.revalidateInventory.mockResolvedValue({ success: true });
  mocks.shouldUseCloudCashierSale.mockResolvedValue({ useCloud: true, mode: 'cloud_cashier_inventory' });
  mocks.assertCashierOperationContextCurrent.mockResolvedValue(true);
  mocks.persistMetadata.mockResolvedValue(true);
};

describe('useEcommercePosCheckoutGate internals', () => {
  it.each([
    [{ success: false }, ['remote.success']],
    [{ claimOwned: false }, ['claimOwned']],
    [{ claimValid: false }, ['claimValid']],
    [{ draftStatus: 'claimed' }, ['draftStatus']],
    [{ draftId: 'another-draft' }, ['draftId']],
    [{ conversionStatus: 'idle' }, ['conversionStatus']],
    [{ conversionOwned: false }, ['conversionOwned']],
    [{ conversionAttemptId: 'another-attempt' }, ['conversionAttemptId']],
    [{ reservedSaleId: 'another-sale' }, ['reservedSaleId']]
  ])('reports the exact failed remote ownership field %j', (patch, expectedFields) => {
    const order = {
      id: 'ecom-order-1',
      ecommerceConversionAttemptId: 'attempt-1'
    };
    const remote = {
      success: true,
      claimOwned: true,
      claimValid: true,
      draftStatus: 'prepared',
      draftId: order.id,
      conversionStatus: 'reserved',
      conversionOwned: true,
      conversionAttemptId: 'attempt-1',
      reservedSaleId: order.id,
      ...patch
    };

    const fields = ecommercePosCheckoutGateInternals.getRemoteOwnershipFailureFields({
      remote,
      order,
      requireConversionReservation: true
    });

    expect(fields).toEqual(expectedFields);
    expect(ecommercePosCheckoutGateInternals.getRemoteOwnershipFailureMessage(fields))
      .toContain(expectedFields[0]);
  });

  it('binds the checkout lock to the same conversion attempt and actor', () => {
    const order = {
      isLockedForCheckout: true,
      ecommerceConversionAttemptId: 'attempt-1',
      ecommerceCheckoutLockAttemptId: 'attempt-1',
      ecommerceCanonicalCheckoutAttemptId: 'checkout-attempt-1',
      ecommerceConversionActorIdentity: 'admin:device',
      ecommerceCheckoutLockActorIdentity: 'admin:device'
    };

    expect(
      ecommercePosCheckoutGateInternals.hasOwnedCheckoutLock(order, 'admin:device')
    ).toBe(true);
    expect(
      ecommercePosCheckoutGateInternals.hasOwnedCheckoutLock(order, 'staff:other')
    ).toBe(false);
  });

  it('keeps snapshot and attempt intact when sale verification is uncertain', () => {
    const result = ecommercePosCheckoutGateInternals.markUncertainSaleResult({
      orderId: 'ecom-order-1',
      code: 'ECOMMERCE_SALE_VERIFICATION_PENDING',
      message: 'No se pudo confirmar todavía si la venta fue registrada.',
      ownedAttemptId: 'attempt-1'
    });

    expect(result).toMatchObject({
      success: false,
      code: 'ECOMMERCE_SALE_VERIFICATION_PENDING',
      saleVerificationPending: true
    });
    expect(mocks.updateConversion).toHaveBeenCalledWith(
      'ecom-order-1',
      ECOMMERCE_CONVERSION_STATUS.ERROR,
      expect.objectContaining({
        ecommerceCheckoutGateStatus: 'blocked',
        ecommerceRemoteConversionStatus: 'reserved',
        ecommerceConversionRecoveryFromStatus: ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE,
        ecommerceConversionError: {
          code: 'ECOMMERCE_SALE_VERIFICATION_PENDING',
          message: 'No se pudo confirmar todavía si la venta fue registrada.'
        }
      })
    );
    const patch = mocks.updateConversion.mock.calls[0][2];
    expect(patch).not.toHaveProperty('ecommerceCheckoutSnapshot');
    expect(patch).not.toHaveProperty('ecommerceConversionAttemptId');
  });

  it('preserves a reserved Cloud conversion when financial authority cannot be established', async () => {
    const orderId = 'ecom-order-1';
    const actorIdentity = 'admin:device';
    const order = {
      id: orderId,
      origin: 'ecommerce',
      items: [{
        id: 'product-1', lineId: 'line-1', ecommerceOrderItemId: 'order-item-1',
        quantity: 1, price: 100, ecommerceSnapshotPrice: 100,
        needsInventoryResolution: false,
        inventoryResolution: { status: 'resolved', mode: 'stock', requiredInventoryQuantity: 1 }
      }],
      revision: 1,
      updatedAt: '2026-07-12T05:00:00.000Z',
      ecommerceOrderId: 'online-ecom-order-1',
      ecommerceOrderCode: 'WEB-1',
      ecommerceLicenseIdentity: 'context-1',
      ecommerceDraftStatus: 'prepared',
      ecommerceClaimToken: 'claim-1',
      ecommerceInventoryStatus: 'ready',
      ecommerceInventoryResolvedAt: '2026-07-12T05:00:00.000Z',
      ecommerceInventoryResolutionVersion: 1,
      ecommerceCloudAuthorityGeneration: 'generation-1',
      ecommerceCloudAuthorityState: 'cloud_preparing',
      checkoutCloudAuthorityVersion: 1,
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.IDLE,
      ecommerceConversionAttemptId: 'attempt-1',
      ecommerceConversionActorIdentity: actorIdentity,
      ecommerceCheckoutLockAttemptId: 'attempt-1',
      ecommerceCheckoutLockActorIdentity: actorIdentity,
      ecommerceCanonicalCheckoutAttemptId: 'checkout-attempt-1',
      ecommerceCheckoutLifecycleVersion: 1,
      ecommerceRemoteConversionStatus: 'reserved',
      isLockedForCheckout: true,
      expectedSubtotal: 100,
      expectedDeliveryFee: 0,
      expectedDiscountTotal: 0,
      expectedTaxTotal: 0,
      expectedTotal: 100,
      currency: 'MXN'
    };
    const snapshotResult = buildEcommerceCheckoutSnapshot(order, {
      contextIdentity: 'context-1',
      permissionsAllowed: true,
      claimOwned: true,
      cloudPreparationAuthorized: true,
      remoteContractVersion: 2,
      actorIdentity,
      claimIdentity: 'claim-1'
    });
    expect(snapshotResult.eligible).toBe(true);
    order.ecommerceCheckoutSnapshot = snapshotResult.snapshot;
    order.ecommerceConversionStatus = ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING;
    mocks.state.activeOrders = new Map([[orderId, order]]);
    mocks.state.currentOrderId = orderId;
    mocks.getRemoteState.mockResolvedValue({
      success: true,
      remoteContractVersion: 2,
      draftStatus: 'prepared',
      draftId: orderId,
      claimOwned: true,
      claimValid: true,
      cloudAuthorityGeneration: 'generation-1',
      cloudPreparationAuthorized: true,
      cloudAuthorityState: 'cloud_preparing',
      conversionStatus: 'reserved',
      conversionOwned: true,
      conversionAttemptId: 'attempt-1',
      reservedSaleId: orderId,
      conversionKey: snapshotResult.snapshot.ecommerceConversionKey,
      convertedSaleId: null
    });
    mocks.findSale.mockResolvedValue(null);
    mocks.revalidateInventory.mockResolvedValue({ success: true });
    mocks.shouldUseCloudCashierSale.mockResolvedValue({
      useCloud: false,
      authority: 'unavailable',
      blocked: true,
      reason: 'financial_data_authority_unverified'
    });
    const checkout = { handleProcessOrder: vi.fn() };
    const gate = createEcommercePosCheckoutGate({ checkout });

    const result = await gate.handleProcessOrder({ paymentMethod: 'cash', amountPaid: 100 }, {
      expectedOrderId: orderId,
      expectedCheckoutAttemptId: 'checkout-attempt-1'
    });

    expect(result).toMatchObject({
      success: false,
      code: 'ECOMMERCE_FINANCIAL_AUTHORITY_UNAVAILABLE',
      preserveEcommerceReservation: true
    });
    expect(checkout.handleProcessOrder).not.toHaveBeenCalled();
    expect(mocks.completeConversion).not.toHaveBeenCalled();
    expect(mocks.finalizeConversion).not.toHaveBeenCalled();
    expect(mocks.persistMetadata).not.toHaveBeenCalled();
    expect(mocks.state.activeOrders.get(orderId)).toMatchObject({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceConversionAttemptId: 'attempt-1'
    });
    expect(mocks.shouldUseCloudCashierSale).toHaveBeenCalledWith(expect.objectContaining({
      expectedAuthoritySnapshot: mocks.authoritySnapshot,
      actorContext: expect.objectContaining({ actorKey: actorIdentity })
    }));
  });

  it('waits for explicit payment confirmation after QuickCaja opens', async () => {
    const { order, snapshot } = buildPreparedEcommerceOrder();
    configureReadyConversion({ order, snapshot });
    mocks.completeConversion.mockResolvedValue({ success: true });
    mocks.finalizeConversion.mockResolvedValue({ success: true });
    const checkout = {
      preparePaymentCashSession: vi.fn()
        .mockResolvedValueOnce({
          success: false,
          code: 'CAJA_NEEDS_OPENING',
          message: 'Abre la caja de esta estación antes de confirmar el pago.'
        })
        .mockResolvedValueOnce({ success: true, required: true }),
      handleProcessOrder: vi.fn().mockResolvedValue({ success: true, saleId: order.id })
    };
    const gate = createEcommercePosCheckoutGate({ checkout });

    const owner = {
      expectedOrderId: order.id,
      expectedCheckoutAttemptId: order.ecommerceCanonicalCheckoutAttemptId
    };
    const result = await gate.handleProcessOrder({ paymentMethod: 'cash', amountPaid: 100 }, owner);

    expect(result).toMatchObject({ success: false, code: 'CAJA_NEEDS_OPENING' });
    expect(checkout.preparePaymentCashSession).toHaveBeenCalledOnce();
    expect(checkout.handleProcessOrder).not.toHaveBeenCalled();
    expect(mocks.persistMetadata).not.toHaveBeenCalled();
    expect(mocks.updateConversion).not.toHaveBeenCalledWith(
      order.id,
      ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE,
      expect.anything()
    );
    expect(mocks.state.activeOrders.get(order.id)).toMatchObject({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceConversionAttemptId: 'attempt-1'
    });
    expect(mocks.state.activeOrders.get(order.id)).not.toHaveProperty('ecommercePaymentConfirmedAt');

    await expect(gate.handleProcessOrder({ paymentMethod: 'cash', amountPaid: 100 }, owner))
      .resolves.toMatchObject({ success: true, saleId: order.id });
    const confirmed = mocks.state.activeOrders.get(order.id);
    expect(checkout.preparePaymentCashSession).toHaveBeenCalledTimes(2);
    expect(checkout.handleProcessOrder).toHaveBeenCalledOnce();
    expect(mocks.persistMetadata).toHaveBeenCalledOnce();
    expect(checkout.handleProcessOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentMethod: 'cash',
        amountPaid: 100,
        __ecommerceCheckout: expect.objectContaining({
          origin: 'ecommerce',
          ecommerceOrderId: order.ecommerceOrderId,
          idempotencyKey: snapshot.ecommerceConversionKey
        })
      }),
      false,
      null,
      owner
    );
    expect(mocks.completeConversion).toHaveBeenCalledOnce();
    expect(mocks.finalizeConversion).toHaveBeenCalledOnce();
    expect(confirmed.ecommercePaymentConfirmedAt).toEqual(expect.any(String));
  });

  it('reverts only the same confirmed attempt when the final cash check closes before FIN01', async () => {
    const { order, snapshot } = buildPreparedEcommerceOrder();
    configureReadyConversion({ order, snapshot });
    mocks.rollbackPaymentConfirmation.mockImplementation(async () => {
      const current = mocks.state.activeOrders.get(order.id);
      mocks.state.activeOrders.set(order.id, {
        ...current,
        ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
        ecommercePaymentConfirmedAt: null,
        ecommerceSaleExecutionMode: null
      });
      return { success: true, reverted: true };
    });
    const checkout = {
      preparePaymentCashSession: vi.fn().mockResolvedValue({ success: true, required: true }),
      handleProcessOrder: vi.fn().mockResolvedValue({
        success: false,
        code: 'CAJA_NEEDS_OPENING',
        preDispatchPreconditionFailed: true
      })
    };
    const gate = createEcommercePosCheckoutGate({ checkout });

    const result = await gate.handleProcessOrder({ paymentMethod: 'cash', amountPaid: 100 }, {
      expectedOrderId: order.id,
      expectedCheckoutAttemptId: order.ecommerceCanonicalCheckoutAttemptId
    });

    expect(result).toMatchObject({ success: false, code: 'CAJA_NEEDS_OPENING', paymentConfirmationReverted: true });
    expect(mocks.rollbackPaymentConfirmation).toHaveBeenCalledWith(expect.objectContaining({
      orderId: order.id,
      attemptId: 'attempt-1',
      checkoutAttemptId: 'checkout-attempt-1',
      expectedConfirmedAt: expect.any(String),
      expectedLicenseIdentity: 'context-1'
    }));
    expect(mocks.completeConversion).not.toHaveBeenCalled();
    expect(checkout.handleProcessOrder).toHaveBeenCalledOnce();
    expect(mocks.state.activeOrders.get(order.id)).toMatchObject({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommercePaymentConfirmedAt: null,
      ecommerceRemoteConversionStatus: 'reserved'
    });
  });

  it('holds online completion when a confirmed cloud sale still needs local projection', async () => {
    const orderId = 'ecom-order-1';
    const actorIdentity = 'admin:device';
    const order = {
      id: orderId,
      origin: 'ecommerce',
      items: [{
        id: 'product-1',
        lineId: 'line-1',
        ecommerceOrderItemId: 'order-item-1',
        quantity: 1,
        price: 100,
        ecommerceSnapshotPrice: 100,
        needsInventoryResolution: false,
        inventoryResolution: { status: 'resolved', mode: 'stock', requiredInventoryQuantity: 1 }
      }],
      revision: 1,
      updatedAt: '2026-07-12T05:00:00.000Z',
      ecommerceOrderId: 'online-ecom-order-1',
      ecommerceOrderCode: 'WEB-1',
      ecommerceLicenseIdentity: 'context-1',
      ecommerceDraftStatus: 'prepared',
      ecommerceClaimToken: 'claim-1',
      ecommerceInventoryStatus: 'ready',
      ecommerceInventoryResolvedAt: '2026-07-12T05:00:00.000Z',
      ecommerceInventoryResolutionVersion: 1,
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.IDLE,
      ecommerceConversionAttemptId: 'attempt-1',
      ecommerceConversionActorIdentity: actorIdentity,
      ecommerceCheckoutLockAttemptId: 'attempt-1',
      ecommerceCheckoutLockActorIdentity: actorIdentity,
      ecommerceCanonicalCheckoutAttemptId: 'checkout-attempt-1',
      ecommerceCheckoutLifecycleVersion: 1,
      ecommerceRemoteConversionStatus: 'reserved',
      isLockedForCheckout: true,
      expectedSubtotal: 100,
      expectedDeliveryFee: 0,
      expectedDiscountTotal: 0,
      expectedTaxTotal: 0,
      expectedTotal: 100,
      currency: 'MXN'
    };
    const snapshotResult = buildEcommerceCheckoutSnapshot(order, {
      contextIdentity: 'context-1',
      permissionsAllowed: true,
      claimOwned: true,
      cloudPreparationAuthorized: true,
      remoteContractVersion: 2,
      actorIdentity,
      claimIdentity: 'claim-1'
    });
    expect(snapshotResult.eligible).toBe(true);
    order.ecommerceCheckoutSnapshot = snapshotResult.snapshot;
    order.ecommerceConversionStatus = ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING;
    mocks.state.activeOrders = new Map([[orderId, order]]);
    mocks.state.currentOrderId = orderId;
    mocks.getRemoteState.mockResolvedValue({
      success: true,
      remoteContractVersion: 2,
      draftStatus: 'prepared',
      draftId: orderId,
      claimOwned: true,
      claimValid: true,
      conversionStatus: 'reserved',
      conversionOwned: true,
      conversionAttemptId: 'attempt-1',
      reservedSaleId: orderId,
      conversionKey: snapshotResult.snapshot.ecommerceConversionKey,
      convertedSaleId: null
    });
    mocks.findSale.mockResolvedValue(null);
    mocks.revalidateInventory.mockResolvedValue({ success: true });
    mocks.persistMetadata.mockResolvedValue(true);
    const preparePaymentCashSession = vi.fn().mockResolvedValue({ success: true, required: true });
    mocks.shouldUseCloudCashierSale.mockResolvedValue({ useCloud: true, mode: 'cloud' });
  mocks.assertCashierOperationContextCurrent.mockResolvedValue(true);

    const checkout = {
      preparePaymentCashSession,
      handleProcessOrder: vi.fn().mockResolvedValue({
        success: true,
        saleId: orderId,
        financialIntentId: 'intent-1',
        cloudCommitted: true,
        projectionPending: true
      })
    };
    const gate = createEcommercePosCheckoutGate({ checkout });
    const result = await gate.handleProcessOrder({ paymentMethod: 'cash', amountPaid: 100 }, {
      expectedOrderId: orderId,
      expectedCheckoutAttemptId: 'checkout-attempt-1'
    });

    expect(result).toMatchObject({
      success: false,
      code: 'ECOMMERCE_FINANCIAL_PROJECTION_PENDING',
      saleVerificationPending: true,
      preserveEcommerceReservation: true,
      financialIntentId: 'intent-1',
      saleId: orderId
    });
    expect(preparePaymentCashSession).toHaveBeenCalledOnce();
    expect(mocks.completeConversion).not.toHaveBeenCalled();
    expect(mocks.finalizeConversion).not.toHaveBeenCalled();
    expect(mocks.state.activeOrders.get(orderId)).toMatchObject({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.ERROR,
      ecommerceCheckoutGateStatus: 'blocked',
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceConversionAttemptId: 'attempt-1',
      ecommerceCheckoutSnapshot: snapshotResult.snapshot
    });
  });
});
