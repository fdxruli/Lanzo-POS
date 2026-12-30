import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  state: null,
  recoverBase: vi.fn(),
  getRemote: vi.fn(),
  findSale: vi.fn(),
  cancelRemote: vi.fn(),
  updateState: vi.fn()
}));

vi.mock('../../../hooks/pos/useActiveOrders', () => ({
  useActiveOrders: {
    getState: () => mocks.state
  }
}));

vi.mock('../ecommercePosConversionServiceBase', () => ({
  recoverEcommercePosConversion: mocks.recoverBase,
  getEcommercePosConversionRemoteState: mocks.getRemote,
  findEcommerceSale: mocks.findSale,
  cancelEcommercePosConversionRemote: mocks.cancelRemote,
  updateEcommerceConversionState: mocks.updateState
}));

import {
  recoverEcommercePosConversion
} from '../ecommercePosConversionService';

const order = {
  id: 'ecom-order-68',
  origin: 'ecommerce',
  ecommerceOrderId: 'order-68',
  ecommerceClaimToken: 'claim-68',
  ecommerceConversionStatus: 'idle',
  ecommerceRemoteConversionStatus: 'idle',
  ecommerceConvertedSaleId: null
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.state = {
    activeOrders: new Map([[order.id, { ...order }]]),
    unlockOrder: vi.fn().mockResolvedValue({ success: true })
  };
  mocks.recoverBase.mockResolvedValue({
    success: true,
    changed: false,
    recoveredStatus: 'idle'
  });
  mocks.getRemote.mockResolvedValue({ success: true, conversionStatus: 'idle' });
  mocks.findSale.mockResolvedValue(null);
  mocks.cancelRemote.mockResolvedValue({ success: true, conversionStatus: 'idle' });
  mocks.updateState.mockImplementation((orderId, status, patch) => {
    const current = mocks.state.activeOrders.get(orderId);
    mocks.state.activeOrders.set(orderId, {
      ...current,
      ...patch,
      ecommerceConversionStatus: status
    });
  });
});

describe('ecommerce expired reservation recovery after reload', () => {
  it('delegates to lifecycle recovery without releasing an expired reservation', async () => {
    const result = await recoverEcommercePosConversion({ orderId: order.id });
    const stored = mocks.state.activeOrders.get(order.id);

    expect(mocks.recoverBase).toHaveBeenCalledWith({ orderId: order.id });
    expect(result).toMatchObject({ success: true, recoveredStatus: 'idle', changed: false });
    expect(stored.ecommerceConversionStatus).toBe('idle');
    expect(mocks.getRemote).not.toHaveBeenCalled();
    expect(mocks.findSale).not.toHaveBeenCalled();
    expect(mocks.cancelRemote).not.toHaveBeenCalled();
    expect(mocks.state.unlockOrder).not.toHaveBeenCalled();
  });

  it('forwards explicit first dispatch only when the operator requests recovery', async () => {
    await recoverEcommercePosConversion({ orderId: order.id, allowPreparedFirstDispatch: true });

    expect(mocks.recoverBase).toHaveBeenCalledWith({ orderId: order.id, allowPreparedFirstDispatch: true });
    expect(mocks.cancelRemote).not.toHaveBeenCalled();
    expect(mocks.state.unlockOrder).not.toHaveBeenCalled();
  });

  it('preserves a pending lifecycle result from the base recovery service', async () => {
    const pending = { success: false, code: 'ECOMMERCE_SALE_VERIFICATION_PENDING', saleVerificationPending: true };
    mocks.recoverBase.mockResolvedValue(pending);

    const result = await recoverEcommercePosConversion({ orderId: order.id });

    expect(result).toEqual(pending);
    expect(mocks.cancelRemote).not.toHaveBeenCalled();
    expect(mocks.state.unlockOrder).not.toHaveBeenCalled();
  });
});
