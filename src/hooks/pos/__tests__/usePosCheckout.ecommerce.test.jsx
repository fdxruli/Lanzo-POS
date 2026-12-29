// @vitest-environment jsdom
import { grantTestActor } from '../../../services/auth/__tests__/actorAccessTestHarness';
import { actorRuntimeController } from '../../../services/auth/actorRuntimeController';
import { checkoutAttemptFields } from '../../../services/financial/checkoutAttemptRecovery';
import { configureActorOperationalPersistence, getPendingActorOperations, assertActorSessionCanClose } from '../../../services/auth/actorOperationalHandoff';
import { db, STORES } from '../../../services/db/dexie';
import { webcrypto } from 'node:crypto';
import { useState } from 'react';
import { financialRequestHashV1 } from '../../../services/financial/financialCanonicalV1';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import toast from 'react-hot-toast';
import GlobalToaster from '../../../components/layout/GlobalToaster';

const mocks = vi.hoisted(() => ({
  appState: null,
  activeState: null,
  showConfirmModal: vi.fn(),
  showMessageModal: vi.fn(),
  broadcastDBChange: vi.fn(),
  dbGet: vi.fn(),
  fefo: vi.fn(),
  cloudStatus: vi.fn(),
  reconcile: vi.fn(),
  closeCloud: vi.fn(),
  retryCloudCloses: vi.fn(),
  persistShadowMessageForCommittedLocalSale: vi.fn(),
  processSale: vi.fn(),
  showReceipt: vi.fn(),
  prepareOutbox: vi.fn(),
  cloudCashierEnabled: false,
  cloudCreditEnabled: false,
  sales: new Map(),
  catalog: new Map(),
  intents: new Map(),
  logs: [],
  intentReadGate: null,
  salesUnavailable: false
}));

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: Object.assign(
    (selector) => selector(mocks.appState),
    { getState: () => mocks.appState }
  )
}));

vi.mock('../../../services/products/productCatalogEvents', () => ({
  broadcastDBChange: mocks.broadcastDBChange
}));

vi.mock('../../../services/utils', () => ({
  showConfirmModal: mocks.showConfirmModal,
  showMessageModal: mocks.showMessageModal
}));

vi.mock('../../../services/db/dexie', () => ({
  STORES: { SALES: 'sales', MENU: 'menu', FINANCIAL_INTENTS: 'intents', TRANSACTION_LOG: 'transaction_log' },
  db: {
    transaction: vi.fn(async (...args) => args.at(-1)()),
    table: vi.fn((name) => ({
      bulkGet: vi.fn(async (ids) => ids.map(id => mocks.catalog.get(id))),
      toArray: vi.fn(async () => {
        const gate = name === 'intents' ? mocks.intentReadGate : null;
        if (name === 'intents') mocks.intentReadGate = null;
        if (gate) await gate;
        return Array.from((name === 'intents' ? mocks.intents : mocks.sales).values());
      }),
      get: vi.fn(async (id) => {
        if (name === 'sales' && mocks.salesUnavailable) throw new Error('IndexedDB unavailable');
        return (name === 'intents' ? mocks.intents : mocks.sales).get(id) || null;
      }),
      filter: predicate => ({ toArray: async () => (
        name === 'transaction_log' ? mocks.logs : Array.from(mocks.sales.values())
      ).filter(predicate) }),
      where: () => ({ anyOf: (types) => ({
        filter: predicate => ({ toArray: async () => {
          const gate = mocks.intentReadGate;
          mocks.intentReadGate = null;
          if (gate) await gate;
          return Array.from(mocks.intents.values()).filter(intent => types.includes(intent.operationType)).filter(predicate);
        } })
      }) }),
      update: vi.fn(async (id, changes) => {
        const current = mocks.sales.get(id);
        if (!current) return 0;
        mocks.sales.set(id, { ...current, ...changes });
        return 1;
      })
    }))
  }
}));

vi.mock('../useActiveOrders', () => ({
  useActiveOrders: Object.assign(
    (selector) => selector(mocks.activeState),
    {
      getState: () => mocks.activeState,
      setState: (partial) => {
        mocks.activeState = { ...mocks.activeState, ...(typeof partial === 'function' ? partial(mocks.activeState) : partial) };
      }
    }
  )
}));

vi.mock('../../../services/sales/fefoSaleValidation', () => ({
  validateFefoSelectionBeforeCheckout: mocks.fefo
}));

vi.mock('../../restaurant/useRestaurantOrderCloudStatus', () => ({
  getRestaurantOrderCloudStatusSnapshot: mocks.cloudStatus
}));

vi.mock('../../../services/restaurant/restaurantOrderReconciliation', () => ({
  reconcileCartWithCancelledRestaurantItems: mocks.reconcile
}));

vi.mock('../../../services/restaurant/restaurantOrderCheckoutClose', () => ({
  closeRestaurantCloudOrderAfterSuccessfulPayment: mocks.closeCloud,
  retryPendingRestaurantCloudOrderCloses: mocks.retryCloudCloses
}));

vi.mock('../../../services/sync/syncConstants', async (importOriginal) => {
  const actual = await importOriginal();

  return {
    ...actual,
    isCloudSalesCashierEnabled: () => mocks.cloudCashierEnabled,
    isCloudSalesCreditEnabled: () => mocks.cloudCreditEnabled,
    isRestaurantOrdersCloudEnabled: () => true
  };
});

vi.mock('../../../services/salesService', () => ({
  processSale: mocks.processSale
}));

vi.mock('../../../services/customerMessaging', async (importOriginal) => ({
  ...await importOriginal(),
  showCustomerMessageOutboxModal: mocks.showReceipt,
  prepareCustomerMessageOutbox: mocks.prepareOutbox
}));

vi.mock('../../../services/salesCloud/salesCloudShadowService', () => ({
  salesCloudShadowService: {
    persistShadowMessageForCommittedLocalSale: mocks.persistShadowMessageForCommittedLocalSale
  }
}));

import { usePosCheckout } from '../usePosCheckout';
import {
  ECOMMERCE_POS_CHECKOUT_MESSAGE,
  ECOMMERCE_POS_CHECKOUT_NOT_ENABLED
} from '../../../services/ecommerce/ecommercePosDraftGuards';

const STALE_CODE = 'POS_CHECKOUT_SNAPSHOT_STALE';
const ECOMMERCE_TARGET_CHANGED = 'ECOMMERCE_CHECKOUT_TARGET_CHANGED';
const STALE_ATTEMPT = 'ECOMMERCE_STALE_CHECKOUT_ATTEMPT';

const createDeferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

const makeOrder = ({
  id = 'order-a',
  origin,
  ecommerceDraftStatus,
  isSaved = true,
  isLockedForCheckout = false,
  createdAt = '2026-08-30T00:00:00.000Z',
  ...overrides
} = {}) => ({
  id,
  origin,
  ...(ecommerceDraftStatus === undefined ? {} : { ecommerceDraftStatus }),
  isSaved,
  createdAt,
  isLockedForCheckout,
  lockedAt: isLockedForCheckout ? '2026-07-11T12:00:00.000Z' : null,
  items: [{ id: 'product-1', name: 'Producto', quantity: 1, price: 20 }],
  total: 20,
  tableData: 'Mesa 1',
  ...overrides
});

const setOrders = (orders, currentOrderId = orders[0]?.id || null) => {
  mocks.activeState.activeOrders = new Map(orders.map((order) => [order.id, order]));
  mocks.activeState.currentOrderId = currentOrderId;
  mocks.activeState.isCurrentOrderLocked = Boolean(
    currentOrderId && mocks.activeState.activeOrders.get(currentOrderId)?.isLockedForCheckout
  );
};

const switchToOrder = (order) => {
  mocks.activeState.activeOrders.set(order.id, order);
  mocks.activeState.currentOrderId = order.id;
  mocks.activeState.isCurrentOrderLocked = Boolean(order.isLockedForCheckout);
};

const makeDeps = (featureOverrides = {}) => {
  const pos = {
    activeOrderId: 'order-a',
    order: [{ id: 'product-1', quantity: 1, price: 20 }],
    cajaActual: { estado: 'abierta' },
    verifySessionIntegrity: vi.fn().mockResolvedValue(true),
    abrirCaja: vi.fn().mockResolvedValue(true),
    asegurarCajaAbierta: vi.fn().mockResolvedValue({ estado: 'abierta' })
  };
  const posSearch = {
    menuVisual: [],
    refreshOutOfStock: vi.fn().mockResolvedValue(undefined)
  };
  const modal = {
    openModal: vi.fn(),
    closeModal: vi.fn()
  };
  const mobileCart = {
    closeCart: vi.fn()
  };
  const prescription = {
    tempPrescriptionData: null,
    setTempPrescriptionData: vi.fn(),
    setPrescriptionItems: vi.fn()
  };
  const features = {
    hasTables: false,
    hasLabFields: false,
    ...featureOverrides
  };
  const fetchActiveTablesCount = vi.fn().mockResolvedValue(undefined);

  return {
    args: {
      pos,
      posSearch,
      modal,
      mobileCart,
      prescription,
      features,
      fetchActiveTablesCount
    },
    pos,
    posSearch,
    modal,
    mobileCart,
    prescription,
    fetchActiveTablesCount
  };
};

const expectEcommerceBlocked = (result) => {
  expect(result).toMatchObject({
    success: false,
    code: ECOMMERCE_POS_CHECKOUT_NOT_ENABLED,
    message: ECOMMERCE_POS_CHECKOUT_MESSAGE
  });
};

const initiateCheckout = async (hookResult, options) => {
  let response;
  await act(async () => {
    response = await hookResult.current.handleInitiateCheckout(options);
  });
  return response;
};

const renderCheckoutWithModal = (deps) => renderHook(() => {
  const [activeModal, setActiveModal] = useState(null);
  const modal = {
    activeModal,
    openModal: name => setActiveModal(name),
    closeModal: name => setActiveModal(current => !name || current === name ? null : current)
  };
  return { ...usePosCheckout({ ...deps.args, modal }), activeModal };
});

const needsOpening = () => Object.assign(new Error('Caja cerrada'), { code: 'CAJA_NEEDS_OPENING' });

const beginQuickCaja = async (result, deps) => {
  deps.pos.asegurarCajaAbierta.mockRejectedValueOnce(needsOpening());
  await initiateCheckout(result);
  let response;
  await act(async () => {
    response = await result.current.handleProcessOrder({ paymentMethod: 'efectivo' });
  });
  expect(response).toMatchObject({ code: 'CAJA_NEEDS_OPENING' });
  expect(result.current.activeModal).toBe('quickCaja');
  return response;
};

const getCheckoutAttemptId = (orderId) => {
  const call = mocks.activeState.lockOrderForCheckout.mock.calls.find(([calledOrderId]) => calledOrderId === orderId);
  expect(call).toBeDefined();
  expect(call[1]).toMatchObject({ checkoutAttemptId: expect.any(String) });
  return call[1].checkoutAttemptId;
};

const mountRealToastLayer = async () => {
  toast.remove();
  vi.stubGlobal('matchMedia', vi.fn(() => ({
    matches: false,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  })));
  render(<GlobalToaster />);
};

beforeEach(() => {
  mocks.catalog.clear();
  grantTestActor({ permissions: ['pos'] });
  vi.clearAllMocks();
  // clearAllMocks preserves pending mockResolvedValueOnce results from an
  // interrupted test, which can turn the next checkout into a false success.
  mocks.processSale.mockReset();
  mocks.sales.clear();
  mocks.intents.clear();
  mocks.logs = [];
  mocks.intentReadGate = null;
  mocks.salesUnavailable = false;
  mocks.appState = {
    licenseDetails: { valid: true },
    companyProfile: { name: 'Lanzo' }
  };
  mocks.activeState = {
    currentOrderId: null,
    activeOrders: new Map(),
    pendingInventoryResolutions: new Map(),
    isCurrentOrderLocked: false,
    updateOrderItems: vi.fn(),
    saveOrderAsOpen: vi.fn().mockResolvedValue({ success: true }),
    lockOrderForCheckout: vi.fn(async (orderId, { checkoutAttemptId = null } = {}) => {
      const order = mocks.activeState.activeOrders.get(orderId);
      if (!order || order.isLockedForCheckout) {
        return { success: false, reason: 'La orden ya está siendo cobrada desde otro dispositivo.' };
      }
      const lockedOrder = {
        ...order,
        checkoutAttemptId,
        isLockedForCheckout: true,
        lockedAt: '2026-07-11T12:00:00.000Z'
      };
      mocks.activeState.activeOrders.set(orderId, lockedOrder);
      mocks.sales.set(orderId, { ...lockedOrder, status: 'open' });
      if (mocks.activeState.currentOrderId === orderId) {
        mocks.activeState.isCurrentOrderLocked = true;
      }
      return { success: true };
    }),
    unlockOrder: vi.fn(async (orderId) => {
      const order = mocks.activeState.activeOrders.get(orderId);
      if (order) {
        mocks.activeState.activeOrders.set(orderId, {
          ...order,
          isLockedForCheckout: false,
          lockedAt: null
        });
      }
      const persisted = mocks.sales.get(orderId);
      if (persisted) {
        mocks.sales.set(orderId, {
          ...persisted,
          isLockedForCheckout: false,
          lockedAt: null
        });
      }
      if (mocks.activeState.currentOrderId === orderId) {
        mocks.activeState.isCurrentOrderLocked = false;
      }
      return { success: true };
    }),
    rotateCurrentOrderForNewSaleAttempt: vi.fn(() => ({ success: true, rotated: false })),
    removeOrder: vi.fn(async (orderId) => {
      mocks.activeState.activeOrders.delete(orderId);
      return { success: true };
    }),
    ensureOrderCreationTimestamp: vi.fn((orderId) => mocks.activeState.activeOrders.get(orderId)?.createdAt || null)
  };
  mocks.showConfirmModal.mockResolvedValue(true);
  mocks.fefo.mockResolvedValue({ blocked: false, warnings: [] });
  mocks.cloudStatus.mockResolvedValue({ skipped: true });
  mocks.reconcile.mockReturnValue({
    hasUnmatchedCancelledItems: false,
    hasRemovableCancelledItems: false,
    kept: [],
    removed: [],
    removedCount: 0
  });
  mocks.closeCloud.mockResolvedValue({ success: true, skipped: true });
  mocks.retryCloudCloses.mockResolvedValue({ success: true, skipped: true });
  mocks.processSale.mockResolvedValue({ success: true, saleId: 'sale-1' });
  mocks.persistShadowMessageForCommittedLocalSale.mockResolvedValue({ success: true, persisted: true });
  mocks.cloudCashierEnabled = false;
  mocks.cloudCreditEnabled = false;
});

afterEach(() => {
  mocks.showMessageModal.mockReset();
  toast.remove();
  vi.unstubAllGlobals();
});

describe('usePosCheckout ecommerce and stale lock ownership', () => {
  it('shows real processing with an open Caja and falls back to recovery on an uncertain result', async () => {
    setOrders([makeOrder()]);
    const deps = makeDeps();
    const sale = createDeferred();
    mocks.processSale.mockReturnValueOnce(sale.promise);
    const { result } = renderCheckoutWithModal(deps);
    await initiateCheckout(result);
    expect(result.current.checkoutPresentation?.phase).toBe('confirmation');
    let pending;
    await act(async () => { pending = result.current.handleProcessOrder({ paymentMethod: 'efectivo' }); });
    await waitFor(() => expect(result.current.checkoutPresentation?.phase).toBe('processing'));
    expect(mocks.processSale).toHaveBeenCalledOnce();
    await act(async () => {
      sale.resolve({ success: false, code: 'LOCAL_COMMIT_UNCERTAIN', retryable: false });
      await pending;
    });
    expect(result.current.checkoutPresentation).toBeNull();
    expect(mocks.activeState.activeOrders.get('order-a').isLockedForCheckout).toBe(true);
  });

  it('tracks prescription capture and removes its presentation when cancelled', async () => {
    const order = makeOrder({ items: [{ id: 'controlled', quantity: 1, price: 20 }] });
    setOrders([order]);
    mocks.catalog.set('controlled', { id: 'controlled', requiresPrescription: true });
    const deps = makeDeps();
    const { result } = renderCheckoutWithModal(deps);
    await initiateCheckout(result);
    expect(result.current.activeModal).toBe('prescription');
    expect(result.current.checkoutPresentation?.phase).toBe('prescription');
    await act(async () => { await result.current.handlePaymentModalClose({ modalName: 'prescription' }); });
    expect(result.current.checkoutPresentation).toBeNull();
    expect(mocks.processSale).not.toHaveBeenCalled();
  });

  it.each([['Local', false], ['Cloud', true]])('keeps the %s prepayment presentation through validation, quick Caja and return to payment', async (_mode, cloud) => {
    setOrders([makeOrder()]);
    mocks.cloudCashierEnabled = cloud;
    const deps = makeDeps();
    const ensure = createDeferred();
    deps.pos.asegurarCajaAbierta.mockReturnValueOnce(ensure.promise);
    const { result } = renderCheckoutWithModal(deps);
    const started = await initiateCheckout(result);
    expect(result.current.checkoutPresentation).toMatchObject({ orderId: 'order-a', attemptId: started.checkoutAttemptId, phase: 'confirmation' });

    let processing;
    await act(async () => {
      processing = result.current.handleProcessOrder({ paymentMethod: 'efectivo' });
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.checkoutPresentation?.phase).toBe('validating'));
    await act(async () => { ensure.reject(needsOpening()); await processing; });
    expect(result.current.activeModal).toBe('quickCaja');
    expect(result.current.checkoutPresentation?.phase).toBe('quickCaja');
    expect(mocks.processSale).not.toHaveBeenCalled();

    const opening = createDeferred();
    deps.pos.abrirCaja.mockReturnValueOnce(opening.promise);
    let submit;
    await act(async () => { submit = result.current.handleQuickCajaSubmit({ openingAmount: 100 }); });
    expect(result.current.checkoutPresentation?.phase).toBe('quickCaja');
    await act(async () => { opening.resolve(true); await submit; });
    expect(result.current.activeModal).toBe('payment');
    expect(result.current.checkoutPresentation).toMatchObject({ attemptId: started.checkoutAttemptId, phase: 'confirmation' });
    expect(mocks.processSale).not.toHaveBeenCalled();
  });

  it.each(['cash', 'card', 'transfer', 'credit', 'mixed'])(
    'preflights an open Cloud cash session for %s before payment confirmation',
    async (paymentMethod) => {
      grantTestActor({ permissions: ['pos', 'pos_credit_sales'] });
      setOrders([makeOrder()]);
      mocks.cloudCashierEnabled = true;
      mocks.cloudCreditEnabled = true;
      const deps = makeDeps();
      deps.pos.asegurarCajaAbierta.mockRejectedValueOnce(needsOpening());
      const { result } = renderCheckoutWithModal(deps);
      await initiateCheckout(result);

      let response;
      await act(async () => {
        response = await result.current.preparePaymentCashSession(
          { paymentMethod, ...(paymentMethod === 'credit' ? { dueDate: '2099-01-01' } : {}) },
          result.current.getPaymentModalOwner()
        );
      });

      expect(response).toMatchObject({ success: false, code: 'CAJA_NEEDS_OPENING' });
      expect(result.current.activeModal).toBe('quickCaja');
      expect(deps.pos.asegurarCajaAbierta).toHaveBeenCalledOnce();
      expect(mocks.processSale).not.toHaveBeenCalled();
      expect(mocks.activeState.activeOrders.get('order-a').isLockedForCheckout).toBe(true);
    }
  );

  it('does not overwrite the return to payment when the first prepayment check completes late', async () => {
    setOrders([makeOrder()]);
    const deps = makeDeps();
    const firstCheck = createDeferred();
    mocks.intentReadGate = firstCheck.promise;
    deps.pos.asegurarCajaAbierta.mockRejectedValueOnce(needsOpening());
    const { result } = renderCheckoutWithModal(deps);
    await initiateCheckout(result);
    let process;
    await act(async () => { process = result.current.handleProcessOrder({ paymentMethod: 'efectivo' }); });
    await waitFor(() => expect(result.current.activeModal).toBe('quickCaja'));
    await act(async () => { await result.current.handleQuickCajaSubmit({}); });
    expect(result.current.activeModal).toBe('payment');
    expect(result.current.checkoutPresentation?.phase).toBe('confirmation');
    await act(async () => { firstCheck.resolve(); await process; });
    expect(result.current.checkoutPresentation?.phase).toBe('confirmation');
    expect(mocks.processSale).not.toHaveBeenCalled();
  });

  it('keeps the quick Caja presentation when opening fails and clears it on cancellation', async () => {
    setOrders([makeOrder()]);
    const deps = makeDeps();
    deps.pos.abrirCaja.mockResolvedValueOnce(false);
    const { result } = renderCheckoutWithModal(deps);
    await beginQuickCaja(result, deps);
    await act(async () => expect(await result.current.handleQuickCajaSubmit({})).toBe(false));
    expect(result.current.checkoutPresentation?.phase).toBe('quickCaja');
    await act(async () => { await result.current.handleQuickCajaClose(); });
    expect(result.current.checkoutPresentation).toBeNull();
    expect(mocks.activeState.activeOrders.get('order-a').isLockedForCheckout).toBe(false);
    expect(mocks.processSale).not.toHaveBeenCalled();
  });

  it('clears prepayment presentation when an opened Caja cannot be verified', async () => {
    setOrders([makeOrder()]);
    const deps = makeDeps();
    const { result } = renderCheckoutWithModal(deps);
    await beginQuickCaja(result, deps);
    deps.pos.asegurarCajaAbierta.mockRejectedValueOnce(new Error('No disponible'));
    await act(async () => expect(await result.current.handleQuickCajaSubmit({})).toMatchObject({
      success: false, cashOpened: true, code: 'CASH_SESSION_UNVERIFIED_AFTER_OPENING'
    }));
    expect(result.current.activeModal).toBeNull();
    expect(result.current.checkoutPresentation).toBeNull();
    expect(mocks.processSale).not.toHaveBeenCalled();
  });

  it('keeps the modal owner available while the operator switches away and back', async () => {
    const first = makeOrder();
    const other = makeOrder({ id: 'order-b' });
    setOrders([first, other]);
    const deps = makeDeps();
    const { result, rerender } = renderCheckoutWithModal(deps);
    const started = await initiateCheckout(result);
    const owner = result.current.getCheckoutModalOwner();
    expect(owner).toMatchObject({
      expectedOrderId: first.id, expectedCheckoutAttemptId: started.checkoutAttemptId
    });

    switchToOrder(other);
    rerender();
    expect(result.current.isCurrentPaymentAttempt(owner)).toBe(false);
    expect(result.current.getCheckoutModalOwner()).toEqual(owner);
    switchToOrder(first);
    rerender();
    expect(result.current.isCurrentPaymentAttempt(owner)).toBe(true);
    expect(result.current.getCheckoutModalOwner()).toEqual(owner);
  });

  it('does not let a stale payment callback for A alter the presentation of B', async () => {
    const a = makeOrder({ id: 'order-a' });
    const b = makeOrder({ id: 'order-b' });
    setOrders([a, b], a.id);
    const deps = makeDeps();
    const { result } = renderCheckoutWithModal(deps);
    const startedA = await initiateCheckout(result);
    await act(async () => { await result.current.handlePaymentModalClose(); });
    switchToOrder(b);
    const startedB = await initiateCheckout(result);
    const before = result.current.checkoutPresentation;
    let stale;
    await act(async () => {
      stale = await result.current.handleProcessOrder({ paymentMethod: 'tarjeta' }, false, null, {
        expectedOrderId: a.id, expectedCheckoutAttemptId: startedA.checkoutAttemptId
      });
    });
    expect(stale).toMatchObject({ staleAttempt: true });
    expect(result.current.checkoutPresentation).toEqual(before);
    expect(result.current.checkoutPresentation).toMatchObject({ orderId: b.id, attemptId: startedB.checkoutAttemptId, phase: 'confirmation' });
    expect(mocks.processSale).not.toHaveBeenCalled();
  });

  it('does not let a delayed quick Caja response for A clear B', async () => {
    const b = makeOrder({ id: 'order-b' });
    setOrders([makeOrder(), b]);
    const deps = makeDeps();
    const opening = createDeferred();
    deps.pos.abrirCaja.mockReturnValueOnce(opening.promise);
    const { result } = renderCheckoutWithModal(deps);
    await beginQuickCaja(result, deps);
    let late;
    await act(async () => { late = result.current.handleQuickCajaSubmit({}); });
    await act(async () => { await result.current.handleQuickCajaClose(); });
    switchToOrder(b);
    const startedB = await initiateCheckout(result);
    const before = result.current.checkoutPresentation;
    await act(async () => { opening.resolve(true); await late; });
    expect(result.current.checkoutPresentation).toEqual(before);
    expect(result.current.checkoutPresentation).toMatchObject({ orderId: b.id, attemptId: startedB.checkoutAttemptId, phase: 'confirmation' });
    expect(mocks.processSale).not.toHaveBeenCalled();
  });

  it('does not restore presentation when the actor changes during Caja opening', async () => {
    setOrders([makeOrder()]);
    const deps = makeDeps();
    const opening = createDeferred();
    deps.pos.abrirCaja.mockReturnValueOnce(opening.promise);
    const { result } = renderCheckoutWithModal(deps);
    await beginQuickCaja(result, deps);
    let pending;
    await act(async () => { pending = result.current.handleQuickCajaSubmit({}); });
    grantTestActor({ actorId: 'another-actor', permissions: ['pos'] });
    await act(async () => { opening.resolve(true); await pending; });
    expect(result.current.checkoutPresentation).toBeNull();
    expect(mocks.processSale).not.toHaveBeenCalled();
  });

  it.each(['intent', 'storage'])('falls back to recovery when %s evidence prevents proving prepayment', async (kind) => {
    setOrders([makeOrder()]);
    const deps = makeDeps();
    const { result } = renderCheckoutWithModal(deps);
    await beginQuickCaja(result, deps);
    if (kind === 'intent') mocks.intents.set('intent', {
      operationType: 'sale.cashier', status: 'PENDING_RECEIPT',
      requestPayload: { sale: { local_sale_id: 'order-a' } }
    });
    else mocks.salesUnavailable = true;
    let response;
    await act(async () => { response = await result.current.handleQuickCajaSubmit({}); });
    expect(response).toMatchObject({ success: false, code: 'CHECKOUT_PREPAYMENT_UNVERIFIED' });
    expect(result.current.checkoutPresentation).toBeNull();
    expect(result.current.activeModal).toBeNull();
    expect(mocks.processSale).not.toHaveBeenCalled();
  });
  it('renders success, error, and warning messages in the app global toaster', async () => {
    await mountRealToastLayer();
    const { showMessageModal } = await vi.importActual('../../../services/utils');

    act(() => {
      showMessageModal('✅ ¡Venta registrada correctamente!', null, { duration: Infinity });
      showMessageModal('Error: No se pudo vender: falta existencia.', null, { type: 'error', duration: Infinity });
      showMessageModal('El resultado del cobro sigue pendiente de confirmación.', null, { type: 'warning', duration: Infinity });
    });

    expect(document.querySelector('[data-rht-toaster]')).toBeInTheDocument();
    expect(screen.getAllByText('✅ ¡Venta registrada correctamente!')).toHaveLength(1);
    expect(screen.getAllByText('Error: No se pudo vender: falta existencia.')).toHaveLength(1);
    expect(screen.getAllByText('El resultado del cobro sigue pendiente de confirmación.')).toHaveLength(1);
  });

  it.each([{ restaurantCloudHydrated: true }, { reservationAuthority: 'cloud' }])(
    'blocks normal checkout from durable cloud ownership when the active tab lacks its marker (%j)', async (marker) => {
      const staleOrder = makeOrder();
      setOrders([staleOrder]);
      const durableOrder = { ...staleOrder, status: 'open', ...marker };
      mocks.sales.set(staleOrder.id, durableOrder);
      const deps = makeDeps({ hasTables: true });
      const hook = renderHook(() => usePosCheckout(deps.args));

      const response = await initiateCheckout(hook.result);

      expect(response).toMatchObject({ success: false, code: 'RESTAURANT_CLOUD_SETTLEMENT_REQUIRED' });
      expect(mocks.activeState.activeOrders.get(staleOrder.id)).toEqual(staleOrder);
      expect(mocks.sales.get(staleOrder.id)).toEqual(durableOrder);
      expect(mocks.activeState.lockOrderForCheckout).not.toHaveBeenCalled();
      expect(mocks.cloudStatus).not.toHaveBeenCalled();
      expect(mocks.fefo).not.toHaveBeenCalled();
      expect(mocks.processSale).not.toHaveBeenCalled();
      expect(deps.pos.verifySessionIntegrity).not.toHaveBeenCalled();
      expect(deps.pos.asegurarCajaAbierta).not.toHaveBeenCalled();
      expect(deps.modal.openModal).not.toHaveBeenCalled();
    }
  );

  it.each([{ restaurantCloudHydrated: true }, { reservationAuthority: 'cloud' }])(
    'blocks payment from durable cloud ownership discovered after the local checkout modal opened (%j)', async (marker) => {
      setOrders([makeOrder()]);
      const deps = makeDeps({ hasTables: true });
      const hook = renderHook(() => usePosCheckout(deps.args));
      await expect(initiateCheckout(hook.result)).resolves.toMatchObject({ success: true });
      const durableOrder = { ...mocks.sales.get('order-a'), ...marker };
      mocks.sales.set('order-a', durableOrder);
      deps.pos.verifySessionIntegrity.mockClear();
      deps.pos.asegurarCajaAbierta.mockClear();
      mocks.cloudStatus.mockClear();
      let response;

      await act(async () => {
        response = await hook.result.current.handleProcessOrder({ paymentMethod: 'cash', amountPaid: 20 });
      });

      expect(response).toMatchObject({ success: false, code: 'RESTAURANT_CLOUD_SETTLEMENT_REQUIRED' });
      expect(mocks.activeState.activeOrders.get('order-a')?.isLockedForCheckout).toBe(false);
      expect(mocks.sales.get('order-a')).toMatchObject({
        id: durableOrder.id,
        ...marker,
        status: durableOrder.status,
        isLockedForCheckout: false
      });
      expect(mocks.processSale).not.toHaveBeenCalled();
      expect(deps.pos.verifySessionIntegrity).not.toHaveBeenCalled();
      expect(deps.pos.asegurarCajaAbierta).not.toHaveBeenCalled();
      expect(mocks.cloudStatus).not.toHaveBeenCalled();
      expect(mocks.activeState.unlockOrder).toHaveBeenNthCalledWith(
        1, 'order-a', { expectedAttemptId: getCheckoutAttemptId('order-a') }
      );
    }
  );

  it('blocks normal checkout when durable terminal evidence is newer than the active local-origin tab', async () => {
    setOrders([makeOrder()]);
    mocks.sales.set('order-a', { id: 'order-a', status: 'open', restaurantCloudTerminalState: 'terminal', restaurantCloudTerminalPaymentStatus: 'paid' });
    const deps = makeDeps({ hasTables: true });
    const hook = renderHook(() => usePosCheckout(deps.args));
    const result = await initiateCheckout(hook.result);
    expect(result).toMatchObject({ success: false, code: 'RESTAURANT_ORDER_ALREADY_PAID' });
    expect(mocks.activeState.lockOrderForCheckout).not.toHaveBeenCalled();
    expect(mocks.cloudStatus).not.toHaveBeenCalled();
    expect(mocks.processSale).not.toHaveBeenCalled();
    expect(deps.modal.openModal).not.toHaveBeenCalled();
  });

  it('blocks remote checkout before kitchen review when no Cloud settlement feature is enabled', async () => {
    setOrders([makeOrder({ restaurantCloudHydrated: true, reservationAuthority: 'cloud' })]);
    const deps = makeDeps({ hasTables: true });
    const hook = renderHook(() => usePosCheckout(deps.args));
    const result = await initiateCheckout(hook.result);
    expect(result).toMatchObject({ success: false, code: 'RESTAURANT_CLOUD_SETTLEMENT_REQUIRED' });
    expect(mocks.showMessageModal).toHaveBeenCalledWith(expect.stringContaining('caja conectada'), null, { type: 'warning' });
    expect(mocks.activeState.lockOrderForCheckout).not.toHaveBeenCalled();
    expect(mocks.cloudStatus).not.toHaveBeenCalled();
    expect(mocks.fefo).not.toHaveBeenCalled();
    expect(mocks.processSale).not.toHaveBeenCalled();
    expect(deps.modal.openModal).not.toHaveBeenCalled();
  });

  it('allows a remote table to enter checkout when Cloud cashier settlement is enabled', async () => {
    mocks.cloudCashierEnabled = true;
    setOrders([makeOrder({ restaurantCloudHydrated: true, reservationAuthority: 'cloud' })]);
    const deps = makeDeps({ hasTables: true });
    const hook = renderHook(() => usePosCheckout(deps.args));

    const result = await initiateCheckout(hook.result);

    expect(result).toMatchObject({ success: true });
    expect(mocks.activeState.lockOrderForCheckout).toHaveBeenCalledWith('order-a', {
      checkoutAttemptId: expect.any(String)
    });
    expect(deps.modal.openModal).toHaveBeenCalledWith('payment');
    expect(mocks.processSale).not.toHaveBeenCalled();
    expect(deps.pos.asegurarCajaAbierta).not.toHaveBeenCalled();
  });

  it('uses the detailed integrity reason without forcing a reload', async () => {
    setOrders([makeOrder()]);
    mocks.appState.lastIntegrityFailure = {
      code: 'STAFF_LOGIN_REQUIRED',
      message: 'Inicia sesión staff para cobrar.'
    };
    const deps = makeDeps();
    deps.pos.verifySessionIntegrity.mockResolvedValue(false);
    const { result } = renderHook(() => usePosCheckout(deps.args));

    await initiateCheckout(result);
    let response;
    await act(async () => {
      response = await result.current.handleProcessOrder({ paymentMethod: 'tarjeta' });
    });

    expect(response).toEqual({
      success: false,
      code: 'STAFF_LOGIN_REQUIRED',
      message: 'Inicia sesión staff para cobrar.'
    });
    expect(mocks.showMessageModal).toHaveBeenCalledWith(
      'Inicia sesión staff para cobrar.',
      null,
      { type: 'warning' }
    );
    expect(mocks.processSale).not.toHaveBeenCalled();
  });

  it.each([
    ['claimed', 'claimed'],
    ['prepared', 'prepared'],
    ['error_releasing', 'error_releasing'],
    ['missing', undefined],
    ['unknown', 'future_state']
  ])('blocks checkout initiation before every effect for status %s', async (_label, ecommerceDraftStatus) => {
    setOrders([makeOrder({ origin: 'ecommerce', ecommerceDraftStatus })]);
    const deps = makeDeps();
    const { result } = renderHook(() => usePosCheckout(deps.args));

    const response = await initiateCheckout(result);

    expectEcommerceBlocked(response);
    expect(mocks.cloudStatus).not.toHaveBeenCalled();
    expect(mocks.activeState.saveOrderAsOpen).not.toHaveBeenCalled();
    expect(mocks.fefo).not.toHaveBeenCalled();
    expect(mocks.activeState.lockOrderForCheckout).not.toHaveBeenCalled();
    expect(deps.mobileCart.closeCart).not.toHaveBeenCalled();
    expect(deps.modal.openModal).not.toHaveBeenCalled();
  });

  it('replaces the mobile cart history layer before opening the payment modal', async () => {
    setOrders([makeOrder()]);
    const deps = makeDeps();
    deps.mobileCart.closeCartForModalTransition = vi.fn();
    const { result } = renderHook(() => usePosCheckout(deps.args));

    const response = await initiateCheckout(result);

    expect(response).toMatchObject({ success: true, orderId: 'order-a' });
    expect(deps.mobileCart.closeCartForModalTransition).toHaveBeenCalledTimes(1);
    expect(deps.mobileCart.closeCart).not.toHaveBeenCalled();
    expect(deps.modal.openModal).toHaveBeenCalledWith('payment');
  });

  it('releases A exactly once when the live order changes from normal A to ecommerce B', async () => {
    const orderA = makeOrder({ id: 'order-a' });
    const orderB = makeOrder({ id: 'order-b', origin: 'ecommerce', ecommerceDraftStatus: 'prepared' });
    setOrders([orderA]);
    const deps = makeDeps();
    const { result } = renderHook(() => usePosCheckout(deps.args));

    await initiateCheckout(result);
    expect(mocks.activeState.activeOrders.get('order-a').isLockedForCheckout).toBe(true);
    switchToOrder(orderB);

    let response;
    await act(async () => {
      response = await result.current.handleProcessOrder({ paymentMethod: 'tarjeta' });
    });

    expect(response).toMatchObject({ success: false, code: STALE_CODE });
    expect(mocks.processSale).not.toHaveBeenCalled();
    expect(deps.pos.verifySessionIntegrity).not.toHaveBeenCalled();
    expect(mocks.activeState.unlockOrder).toHaveBeenCalledTimes(1);
    const attemptId = getCheckoutAttemptId('order-a');
    expect(mocks.activeState.unlockOrder).toHaveBeenNthCalledWith(1, 'order-a', { expectedAttemptId: attemptId });
    expect(mocks.activeState.activeOrders.get('order-a').isLockedForCheckout).toBe(false);
    expect(mocks.activeState.activeOrders.get('order-b')).toEqual(orderB);
    expect(mocks.activeState.unlockOrder.mock.calls.map(([orderId]) => orderId)).toEqual(['order-a']);
  });

  it('returns stale and releases A once when the live order changes from normal A to normal C', async () => {
    const orderA = makeOrder({ id: 'order-a' });
    const orderC = makeOrder({ id: 'order-c' });
    setOrders([orderA]);
    const deps = makeDeps();
    const { result } = renderHook(() => usePosCheckout(deps.args));

    await initiateCheckout(result);
    switchToOrder(orderC);

    let response;
    await act(async () => {
      response = await result.current.handleProcessOrder({ paymentMethod: 'tarjeta' });
    });

    expect(response).toMatchObject({ success: false, code: STALE_CODE });
    expect(mocks.processSale).not.toHaveBeenCalled();
    expect(mocks.activeState.unlockOrder).toHaveBeenCalledTimes(1);
    expect(mocks.activeState.unlockOrder).toHaveBeenNthCalledWith(1, 'order-a', {
      expectedAttemptId: getCheckoutAttemptId('order-a')
    });
    expect(mocks.activeState.unlockOrder.mock.calls.map(([orderId]) => orderId)).toEqual(['order-a']);
  });

  it('does not repeat unlock when the payment modal closes after invalidation already released A', async () => {
    const orderA = makeOrder({ id: 'order-a' });
    const orderC = makeOrder({ id: 'order-c' });
    setOrders([orderA]);
    const deps = makeDeps();
    const { result } = renderHook(() => usePosCheckout(deps.args));

    await initiateCheckout(result);
    switchToOrder(orderC);
    await act(async () => {
      await result.current.handleProcessOrder({ paymentMethod: 'tarjeta' });
    });
    await act(async () => {
      await result.current.handlePaymentModalClose();
    });

    expect(mocks.activeState.unlockOrder).toHaveBeenCalledTimes(1);
    expect(deps.modal.closeModal).toHaveBeenCalledWith('payment');
  });

  it('releases the owned prepayment checkout when the prescription modal is abandoned', async () => {
    const controlledOrder = makeOrder({
      total: 65,
      items: [{ id: 'controlled-product', quantity: 1, price: 65, requiresPrescription: true }]
    });
    setOrders([controlledOrder]);
    const deps = makeDeps({ hasLabFields: true });
    deps.args.pos.order = controlledOrder.items;
    deps.args.posSearch.menuVisual = [{ id: 'controlled-product', requiresPrescription: true }];
    const { result } = renderHook(() => usePosCheckout(deps.args));

    await initiateCheckout(result);
    expect(deps.modal.openModal).toHaveBeenCalledWith('prescription');
    expect(deps.modal.openModal).not.toHaveBeenCalledWith('payment');

    let closeResult;
    await act(async () => {
      closeResult = await result.current.handlePaymentModalClose({ modalName: 'prescription' });
    });

    expect(closeResult).toMatchObject({ success: true, closed: true });
    expect(mocks.activeState.unlockOrder).toHaveBeenCalledTimes(1);
    expect(mocks.activeState.unlockOrder).toHaveBeenCalledWith('order-a', {
      expectedAttemptId: getCheckoutAttemptId('order-a')
    });
    expect(deps.modal.closeModal).toHaveBeenCalledWith('prescription');
    expect(deps.modal.closeModal).not.toHaveBeenCalledWith('payment');
    expect(mocks.activeState.activeOrders.get('order-a')).toMatchObject({
      isLockedForCheckout: false,
      items: controlledOrder.items
    });
    expect(mocks.processSale).not.toHaveBeenCalled();
  });

  it('requests a prescription from the persisted catalog even when the item is absent from the visible page', async () => {
    const order = makeOrder({ items: [{ id: 'old-medicine', quantity: 1, price: 20 }] });
    setOrders([order]);
    mocks.catalog.set('old-medicine', { id: 'old-medicine', requiresPrescription: true });
    const deps = makeDeps({ hasLabFields: false });
    deps.args.pos.order = order.items;
    deps.args.posSearch.menuVisual = [];
    const { result } = renderHook(() => usePosCheckout(deps.args));
    await initiateCheckout(result);
    expect(deps.modal.openModal).toHaveBeenCalledWith('prescription');
  });

  it('blocks stale quick caja submit, releases A once and never unlocks B', async () => {
    const orderA = makeOrder({ id: 'order-a' });
    const orderB = makeOrder({ id: 'order-b', origin: 'ecommerce', ecommerceDraftStatus: 'prepared' });
    setOrders([orderA]);
    const deps = makeDeps();
    const { result } = renderHook(() => usePosCheckout(deps.args));

    await initiateCheckout(result);
    deps.modal.openModal.mockClear();
    switchToOrder(orderB);

    let response;
    await act(async () => {
      response = await result.current.handleQuickCajaSubmit({ openingAmount: 100 });
    });

    expect(response).toMatchObject({ success: false, code: STALE_CODE });
    expect(deps.pos.abrirCaja).not.toHaveBeenCalled();
    expect(deps.modal.openModal).not.toHaveBeenCalledWith('payment');
    expect(mocks.activeState.unlockOrder).toHaveBeenCalledTimes(1);
    expect(mocks.activeState.unlockOrder).toHaveBeenNthCalledWith(1, 'order-a', {
      expectedAttemptId: getCheckoutAttemptId('order-a')
    });
    expect(mocks.activeState.unlockOrder.mock.calls.map(([orderId]) => orderId)).toEqual(['order-a']);
  });

  it('keeps its lock during an eligible direct stock warning and reuses it with the exact approval', async () => {
    const orderA = makeOrder({ id: 'order-a' });
    setOrders([orderA]);
    const deps = makeDeps();
    const approval = { version: 1, saleId: 'order-a', attemptId: 'same-attempt', maxMissing: { 'ingredient-1': 1 } };
    mocks.processSale
      .mockResolvedValueOnce({
        success: false, errorType: 'STOCK_WARNING', message: 'Stock cambió',
        partialAuthorizationProposal: approval
      })
      .mockResolvedValueOnce({ success: true, saleId: 'sale-force' });
    const { result } = renderHook(() => usePosCheckout(deps.args));

    await initiateCheckout(result);
    let firstResponse;
    await act(async () => {
      firstResponse = await result.current.handleProcessOrder({ paymentMethod: 'tarjeta' });
    });

    expect(firstResponse).toMatchObject({ success: false, errorType: 'STOCK_WARNING' });
    expect(mocks.activeState.unlockOrder).not.toHaveBeenCalled();
    expect(mocks.activeState.activeOrders.get('order-a').isLockedForCheckout).toBe(true);
    expect(mocks.activeState.lockOrderForCheckout).toHaveBeenCalledTimes(1);

    const warningCall = mocks.showMessageModal.mock.calls.find(([message]) => message === 'Stock cambió');
    expect(warningCall?.[1]).toEqual(expect.any(Function));

    await act(async () => {
      await warningCall[1]();
    });

    expect(mocks.activeState.lockOrderForCheckout).toHaveBeenCalledTimes(1);
    expect(mocks.processSale).toHaveBeenCalledTimes(2);
    const firstAttemptPayload = mocks.processSale.mock.calls[0][0];
    const retryPayload = mocks.processSale.mock.calls[1][0];
    expect(retryPayload).toMatchObject({
      ignoreStock: true,
      partialAuthorization: approval,
      activeOrderId: 'order-a'
    });
    expect(retryPayload).not.toHaveProperty('createdAt');
    expect(firstAttemptPayload.saleTimestamp).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect(retryPayload.saleTimestamp).toBe(firstAttemptPayload.saleTimestamp);
    expect(mocks.sales.get('order-a').checkoutSaleTimestamp).toBe(retryPayload.saleTimestamp);
    expect(mocks.activeState.removeOrder).toHaveBeenCalledWith('order-a');
    expect(mocks.activeState.unlockOrder).not.toHaveBeenCalled();
  });

  it('does not offer forced checkout when the stock warning lacks eligible authorization', async () => {
    setOrders([makeOrder({ id: 'order-a' })]);
    const deps = makeDeps();
    mocks.processSale.mockResolvedValue({
      success: false, errorType: 'STOCK_WARNING', message: 'Stock cambió',
      eligibleForPartial: false
    });
    const { result } = renderHook(() => usePosCheckout(deps.args));

    await initiateCheckout(result);
    let response;
    await act(async () => {
      response = await result.current.handleProcessOrder({ paymentMethod: 'tarjeta' });
    });

    expect(response).toMatchObject({ success: false, errorType: 'STOCK_WARNING' });
    expect(mocks.showMessageModal).toHaveBeenCalledWith(
      'Stock cambió\n\nEsta venta no admite autorización parcial.',
      null, expect.objectContaining({ title: 'Inventario insuficiente' })
    );
    expect(mocks.activeState.unlockOrder).toHaveBeenCalledTimes(1);
    expect(mocks.processSale).toHaveBeenCalledTimes(1);
    expect(mocks.activeState.activeOrders.get('order-a').isLockedForCheckout).toBe(false);
  });

  it('releases A exactly once when the user cancels the normal payment modal', async () => {
    setOrders([makeOrder({ id: 'order-a' })]);
    const deps = makeDeps();
    const { result } = renderHook(() => usePosCheckout(deps.args));

    await initiateCheckout(result);
    const attemptId = getCheckoutAttemptId('order-a');
    await act(async () => {
      await result.current.handlePaymentModalClose();
    });

    expect(mocks.activeState.unlockOrder).toHaveBeenCalledTimes(1);
    expect(mocks.activeState.unlockOrder).toHaveBeenNthCalledWith(1, 'order-a', { expectedAttemptId: attemptId });
    expect(mocks.activeState.activeOrders.get('order-a').isLockedForCheckout).toBe(false);
  });

  it('releases A once after processSale returns an error and does not retry automatically', async () => {
    setOrders([makeOrder({ id: 'order-a' })]);
    const deps = makeDeps();
    mocks.processSale.mockResolvedValue({ success: false, errorType: 'VALIDATION', message: 'No se pudo vender' });
    const { result } = renderHook(() => usePosCheckout(deps.args));

    await initiateCheckout(result);
    let response;
    await act(async () => {
      response = await result.current.handleProcessOrder({ paymentMethod: 'tarjeta' });
    });

    expect(response).toMatchObject({ success: false, errorType: 'VALIDATION' });
    expect(mocks.processSale).toHaveBeenCalledTimes(1);
    expect(mocks.activeState.unlockOrder).toHaveBeenCalledTimes(1);
    expect(mocks.activeState.activeOrders.get('order-a').isLockedForCheckout).toBe(false);
  });

  it('consumes a successful sale without a later unlock rollback', async () => {
    setOrders([makeOrder({ id: 'order-a' })]);
    const deps = makeDeps();
    const { result } = renderHook(() => usePosCheckout(deps.args));

    await initiateCheckout(result);
    let response;
    await act(async () => {
      response = await result.current.handleProcessOrder({ paymentMethod: 'tarjeta' });
    });

    expect(response).toMatchObject({ success: true, saleId: 'sale-1' });
    expect(mocks.activeState.removeOrder).toHaveBeenCalledWith('order-a');
    expect(mocks.activeState.unlockOrder).not.toHaveBeenCalled();
    expect(mocks.broadcastDBChange).toHaveBeenCalledWith({
      action: 'sale-completed', saleId: 'sale-1', productIds: ['product-1']
    });
  });

  it('requests one success confirmation after the payment form closes', async () => {
    setOrders([makeOrder({ id: 'order-a' })]);
    const deps = makeDeps();
    deps.pos.asegurarCajaAbierta.mockResolvedValue({ id: 'cash-open', estado: 'abierta' });
    const { result } = renderHook(() => usePosCheckout(deps.args));

    await initiateCheckout(result);
    await act(async () => {
      await result.current.handleProcessOrder({ paymentMethod: 'efectivo', amountPaid: 20, sendReceipt: false });
    });

    expect(mocks.showMessageModal).toHaveBeenCalledWith('✅ ¡Venta registrada correctamente!');
    expect(deps.modal.closeModal).toHaveBeenCalled();
    expect(mocks.showMessageModal).toHaveBeenCalledTimes(1);
    expect(mocks.processSale).toHaveBeenCalledWith(expect.objectContaining({ paymentData: expect.objectContaining({ sendReceipt: false }) }));
    expect(mocks.showReceipt).not.toHaveBeenCalled();
    expect(mocks.prepareOutbox).not.toHaveBeenCalled();
  });

  it('opens the prepared receipt without a duplicate success toast', async () => {
    setOrders([makeOrder({ id: 'order-a' })]);
    const deps = makeDeps();
    const record = { id: 'receipt-1' };
    mocks.processSale.mockResolvedValue({ success: true, saleId: 'sale-1', notificationResult: { status: 'ready', payload: {}, outboxRecord: record } });
    const { result } = renderHook(() => usePosCheckout(deps.args));
    await initiateCheckout(result);
    await act(async () => {
      await result.current.handleProcessOrder({ paymentMethod: 'tarjeta', sendReceipt: true });
    });
    expect(mocks.showReceipt).toHaveBeenCalledExactlyOnceWith(record, { title: 'Comprobante de venta' });
    expect(mocks.showMessageModal).not.toHaveBeenCalled();
    expect(mocks.prepareOutbox).not.toHaveBeenCalled();
  });

  it('configures the existing success toast for three seconds', async () => {
    const success = vi.spyOn(toast, 'success').mockImplementation(() => 'toast-id');
    try {
      const { showMessageModal } = await vi.importActual('../../../services/utils');
      showMessageModal('✅ ¡Venta registrada correctamente!');
      expect(success).toHaveBeenCalledExactlyOnceWith('✅ ¡Venta registrada correctamente!', { duration: 3000 });
    } finally {
      success.mockRestore();
    }
  });

  it('reports the rejection reason through the existing notification channel', async () => {
    setOrders([makeOrder({ id: 'order-a' })]);
    const deps = makeDeps();
    deps.pos.asegurarCajaAbierta.mockResolvedValue({ id: 'cash-open', estado: 'abierta' });
    mocks.processSale.mockResolvedValue({
      success: false,
      errorType: 'VALIDATION',
      message: 'No se pudo vender: falta existencia.'
    });
    const { result } = renderHook(() => usePosCheckout(deps.args));

    await initiateCheckout(result);
    await act(async () => {
      await result.current.handleProcessOrder({ paymentMethod: 'efectivo', amountPaid: 20 });
    });

    expect(mocks.showMessageModal).toHaveBeenCalledWith(
      'Error: No se pudo vender: falta existencia.',
      null,
      { type: 'error' }
    );
    expect(mocks.showMessageModal).toHaveBeenCalledTimes(1);
  });

  it('shows a pending warning for an uncertain commit without claiming success or inviting a retry', async () => {
    setOrders([makeOrder({ id: 'order-a' })]);
    const deps = makeDeps();
    deps.pos.asegurarCajaAbierta.mockResolvedValue({ id: 'cash-open', estado: 'abierta' });
    mocks.processSale.mockResolvedValue({ success: false, code: 'LOCAL_COMMIT_UNCERTAIN', retryable: false });
    const { result } = renderHook(() => usePosCheckout(deps.args));

    await initiateCheckout(result);
    let response;
    await act(async () => {
      response = await result.current.handleProcessOrder({ paymentMethod: 'efectivo', amountPaid: 20 });
    });

    expect(mocks.showMessageModal).toHaveBeenCalledWith(
      'El resultado del cobro sigue pendiente de confirmación. Revisa Ventas → Historial; no lo repitas.',
      null,
      { type: 'warning', duration: 7000 }
    );
    expect(mocks.showMessageModal).toHaveBeenCalledTimes(1);
    expect(response).toMatchObject({ code: 'LOCAL_COMMIT_UNCERTAIN' });
    expect(deps.modal.closeModal).toHaveBeenCalled();
    expect(mocks.activeState.unlockOrder).not.toHaveBeenCalled();
  });

  it('uses the freshly ensured station session instead of a stale cajaActual snapshot', async () => {
    setOrders([makeOrder({ id: 'order-a' })]);
    const deps = makeDeps();
    deps.pos.cajaActual = {
      id: 'cash-station-a',
      estado: 'abierta',
      cashStationId: 'station-a'
    };
    deps.pos.asegurarCajaAbierta.mockResolvedValue({
      id: 'cash-station-b',
      status: 'open',
      cashStationId: 'station-b'
    });
    const { result } = renderHook(() => usePosCheckout(deps.args));

    await initiateCheckout(result);
    await act(async () => {
      await result.current.handleProcessOrder({ paymentMethod: 'efectivo' });
    });

    expect(deps.pos.asegurarCajaAbierta).toHaveBeenCalledTimes(1);
    expect(mocks.processSale).toHaveBeenCalledWith(expect.objectContaining({
      paymentData: expect.objectContaining({
        cashSessionId: 'cash-station-b',
        cashStationId: 'station-b'
      })
    }));
    expect(mocks.processSale.mock.calls[0][0].paymentData.cashSessionId).not.toBe('cash-station-a');
  });

  it('keeps a failed unlock recoverable and retries only A when the modal closes', async () => {
    const orderA = makeOrder({ id: 'order-a' });
    const orderC = makeOrder({ id: 'order-c' });
    setOrders([orderA]);
    const deps = makeDeps();
    mocks.activeState.unlockOrder
      .mockResolvedValueOnce({ success: false, reason: 'dexie_failed' })
      .mockImplementationOnce(async (orderId) => {
        const order = mocks.activeState.activeOrders.get(orderId);
        mocks.activeState.activeOrders.set(orderId, { ...order, isLockedForCheckout: false, lockedAt: null });
        const persisted = mocks.sales.get(orderId);
        if (persisted) mocks.sales.set(orderId, { ...persisted, isLockedForCheckout: false, lockedAt: null });
        return { success: true };
      });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { result } = renderHook(() => usePosCheckout(deps.args));

    await initiateCheckout(result);
    switchToOrder(orderC);

    let response;
    await act(async () => {
      response = await result.current.handleProcessOrder({ paymentMethod: 'tarjeta' });
    });

    expect(response).toMatchObject({ success: false, code: STALE_CODE });
    expect(mocks.processSale).not.toHaveBeenCalled();
    expect(mocks.activeState.unlockOrder).toHaveBeenCalledTimes(1);
    const attemptId = getCheckoutAttemptId('order-a');
    expect(mocks.activeState.unlockOrder).toHaveBeenNthCalledWith(1, 'order-a', { expectedAttemptId: attemptId });

    await act(async () => {
      await result.current.handlePaymentModalClose();
    });

    expect(mocks.activeState.unlockOrder).toHaveBeenCalledTimes(2);
    expect(mocks.activeState.unlockOrder).toHaveBeenNthCalledWith(2, 'order-a', { expectedAttemptId: attemptId });
    expect(mocks.activeState.unlockOrder.mock.calls.map(([orderId]) => orderId)).toEqual(['order-a', 'order-a']);
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('preserves normal quick caja for the same live order', async () => {
    setOrders([makeOrder({ id: 'order-a' })]);
    const deps = makeDeps();
    const { result } = renderHook(() => usePosCheckout(deps.args));

    await initiateCheckout(result);
    let response;
    await act(async () => {
      response = await result.current.handleQuickCajaSubmit({ openingAmount: 100 });
    });

    expect(response).toBe(true);
    expect(deps.pos.abrirCaja).toHaveBeenCalledWith({ openingAmount: 100 });
    expect(deps.pos.asegurarCajaAbierta).toHaveBeenCalledTimes(1);
    expect(deps.modal.closeModal).toHaveBeenCalledWith('quickCaja');
    expect(deps.modal.openModal).toHaveBeenCalledWith('payment');
    expect(mocks.activeState.unlockOrder).not.toHaveBeenCalled();
  });

  it('releases only A when selection changes to B after A acquired the lock', async () => {
    const fefo = createDeferred();
    const orderA = makeOrder({
      id: 'ecom-order-a',
      origin: 'ecommerce',
      ecommerceDraftStatus: 'prepared',
      ecommerceCheckoutGateStatus: 'authorized'
    });
    const orderB = makeOrder({
      id: 'ecom-order-b',
      origin: 'ecommerce',
      ecommerceDraftStatus: 'prepared',
      ecommerceCheckoutGateStatus: 'authorized'
    });
    setOrders([orderA, orderB], orderA.id);
    mocks.fefo.mockReturnValueOnce(fefo.promise);
    const deps = makeDeps();
    const { result } = renderHook(() => usePosCheckout(deps.args));

    let initiation;
    act(() => {
      initiation = result.current.handleInitiateCheckout({
        expectedOrderId: orderA.id,
        expectedOrigin: 'ecommerce'
      });
    });

    await waitFor(() => expect(mocks.activeState.lockOrderForCheckout).toHaveBeenCalledWith(orderA.id, {
      checkoutAttemptId: expect.any(String)
    }));
    const attemptId = getCheckoutAttemptId(orderA.id);
    switchToOrder(orderB);
    fefo.resolve({ blocked: false, warnings: [] });

    await expect(initiation).resolves.toMatchObject({
      success: false,
      code: ECOMMERCE_TARGET_CHANGED
    });
    expect(mocks.activeState.unlockOrder).toHaveBeenCalledTimes(1);
    expect(mocks.activeState.unlockOrder).toHaveBeenNthCalledWith(1, orderA.id, { expectedAttemptId: attemptId });
    expect(mocks.activeState.unlockOrder.mock.calls.map(([orderId]) => orderId)).toEqual([orderA.id]);
    expect(mocks.activeState.activeOrders.get(orderA.id).isLockedForCheckout).toBe(false);
    expect(mocks.activeState.activeOrders.get(orderB.id)).toEqual(orderB);
    expect(deps.modal.openModal).not.toHaveBeenCalledWith('payment');
    expect(deps.modal.closeModal).not.toHaveBeenCalled();
  });

  it('does not let stale A close or unlock the active snapshot of B', async () => {
    const orderA = makeOrder({
      id: 'ecom-order-a',
      origin: 'ecommerce',
      ecommerceDraftStatus: 'prepared',
      ecommerceCheckoutGateStatus: 'authorized'
    });
    const orderB = makeOrder({
      id: 'ecom-order-b',
      origin: 'ecommerce',
      ecommerceDraftStatus: 'prepared',
      ecommerceCheckoutGateStatus: 'authorized'
    });
    setOrders([orderA, orderB], orderB.id);
    const deps = makeDeps();
    const { result } = renderHook(() => usePosCheckout(deps.args));

    const startedB = await initiateCheckout(result, {
      expectedOrderId: orderB.id,
      expectedOrigin: 'ecommerce'
    });
    expect(startedB).toMatchObject({ success: true, orderId: orderB.id });
    expect(mocks.activeState.activeOrders.get(orderB.id).isLockedForCheckout).toBe(true);
    deps.modal.closeModal.mockClear();
    mocks.activeState.unlockOrder.mockClear();

    switchToOrder(orderA);
    let staleClose;
    await act(async () => {
      staleClose = await result.current.handlePaymentModalClose({
        expectedOrderId: orderA.id,
        expectedCheckoutAttemptId: 'canonical-attempt-a'
      });
    });

    expect(staleClose).toMatchObject({
      ignored: true,
      staleAttempt: true,
      code: STALE_ATTEMPT
    });
    expect(deps.modal.closeModal).not.toHaveBeenCalled();
    expect(mocks.activeState.unlockOrder).not.toHaveBeenCalled();
    expect(mocks.activeState.activeOrders.get(orderB.id).isLockedForCheckout).toBe(true);

    switchToOrder(mocks.activeState.activeOrders.get(orderB.id));
    await act(async () => {
      await result.current.handlePaymentModalClose({
        expectedOrderId: orderB.id,
        expectedCheckoutAttemptId: startedB.checkoutAttemptId
      });
    });
    expect(mocks.activeState.unlockOrder).toHaveBeenCalledWith(orderB.id, { expectedAttemptId: startedB.checkoutAttemptId });
    expect(deps.modal.closeModal).toHaveBeenCalledWith('payment');
  });

  it('does not invalidate B when A tries to start while B owns the tab checkout', async () => {
    const orderA = makeOrder({
      id: 'ecom-order-a',
      origin: 'ecommerce',
      ecommerceDraftStatus: 'prepared',
      ecommerceCheckoutGateStatus: 'authorized'
    });
    const orderB = makeOrder({
      id: 'ecom-order-b',
      origin: 'ecommerce',
      ecommerceDraftStatus: 'prepared',
      ecommerceCheckoutGateStatus: 'authorized'
    });
    setOrders([orderA, orderB], orderB.id);
    const deps = makeDeps();
    const { result } = renderHook(() => usePosCheckout(deps.args));

    const startedB = await initiateCheckout(result, {
      expectedOrderId: orderB.id,
      expectedOrigin: 'ecommerce'
    });
    switchToOrder(orderA);
    const startA = await initiateCheckout(result, {
      expectedOrderId: orderA.id,
      expectedOrigin: 'ecommerce'
    });

    expect(startedB).toMatchObject({ success: true, orderId: orderB.id });
    expect(startA).toMatchObject({
      success: false,
      ignored: true,
      code: 'POS_CHECKOUT_ALREADY_ACTIVE_FOR_ANOTHER_ORDER',
      orderId: orderB.id,
      checkoutAttemptId: startedB.checkoutAttemptId
    });
    expect(mocks.activeState.lockOrderForCheckout).toHaveBeenCalledTimes(1);
    expect(mocks.activeState.lockOrderForCheckout).toHaveBeenCalledWith(orderB.id, {
      checkoutAttemptId: startedB.checkoutAttemptId
    });
    expect(mocks.activeState.unlockOrder).not.toHaveBeenCalled();
    expect(mocks.activeState.activeOrders.get(orderB.id).isLockedForCheckout).toBe(true);
    expect(mocks.activeState.activeOrders.get(orderA.id).isLockedForCheckout).toBe(false);
    expect(deps.modal.closeModal).not.toHaveBeenCalled();
  });
});


it.each(['LOCAL_COMMIT_UNCERTAIN', 'CLOUD_COMMIT_UNCERTAIN'])('retains the checkout lock for %s when prescription is closed', async code => {
  setOrders([makeOrder()]);
  const deps = makeDeps();
  mocks.processSale.mockResolvedValue({ success: false, code, retryable: false });
  const hook = renderHook(() => usePosCheckout(deps.args));
  await initiateCheckout(hook.result);
  await act(async () => {
    expect(await hook.result.current.handleProcessOrder({ paymentMethod: 'tarjeta' }))
      .toMatchObject({ code });
    expect(await hook.result.current.handlePaymentModalClose({ modalName: 'prescription' }))
      .toMatchObject({ code, released: false });
  });
  expect(mocks.activeState.unlockOrder).not.toHaveBeenCalled();
  expect(mocks.activeState.activeOrders.get('order-a').isLockedForCheckout).toBe(true);
  hook.unmount();
});

it('detaches a locally uncertain legacy ecommerce checkout only for its durably protected reviewer', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const orderA = makeOrder({ id: 'ecom-order-a', isSaved: false, tableData: null });
  const orderB = makeOrder({ id: 'order-b' });
  setOrders([orderA, orderB]);
  const deps = makeDeps();
  const hook = renderHook(() => usePosCheckout(deps.args));
  const { checkoutAttemptId } = await initiateCheckout(hook.result, { expectedOrderId: orderA.id });
  mocks.processSale.mockResolvedValueOnce({ success: false, code: 'LOCAL_COMMIT_UNCERTAIN', retryable: false });
  await act(async () => {
    await hook.result.current.handleProcessOrder({ paymentMethod: 'efectivo', amountPaid: 20 });
  });

  const actor = actorRuntimeController.capture('pos');
  const review = {
    version: 1,
    kind: 'historical_protection',
    orderId: orderA.id,
    ecommerceOrderId: 'order-a',
    licenseIdentity: 'license-a',
    generation: 'historical-generation-a',
    state: 'review_protected',
    financialMode: 'unknown',
    terminalResolution: null,
    protectedAt: new Date().toISOString(),
    protectedByActorKey: actor.actorKey,
    protectedByDeviceRef: actor.deviceRef,
    tenantOpaqueId: actor.tenant.opaqueId,
    tenantDatabaseName: actor.tenant.databaseName
  };
  mocks.sales.set(orderA.id, {
    ...mocks.sales.get(orderA.id),
    origin: 'ecommerce',
    ecommerceOrderId: 'order-a',
    ecommerceLicenseIdentity: 'license-a',
    ecommerceFinancialReviewGeneration: review.generation,
    ecommerceFinancialReviewState: 'review_protected',
    ecommerceFinancialReview: review
  });
  switchToOrder(orderB);

  const startB = await initiateCheckout(hook.result, { expectedOrderId: orderB.id });

  expect(startB).toMatchObject({ success: true, orderId: orderB.id });
  expect(mocks.activeState.unlockOrder).not.toHaveBeenCalled();
  expect(mocks.sales.get(orderA.id)).toMatchObject({
    isLockedForCheckout: true,
    checkoutAttemptId,
    ecommerceFinancialReviewGeneration: review.generation
  });
  // The uncertain legacy modal owner has been detached before opening B; its
  // late payment callback must no longer be accepted as the current attempt.
  expect(hook.result.current.isCurrentPaymentAttempt()).toBe(false);
});

it('does not detach an uncertain legacy ecommerce checkout protected by another actor', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const orderA = makeOrder({ id: 'ecom-order-a', isSaved: false, tableData: null });
  const orderB = makeOrder({ id: 'order-b' });
  setOrders([orderA, orderB]);
  const deps = makeDeps();
  const hook = renderHook(() => usePosCheckout(deps.args));
  const { checkoutAttemptId } = await initiateCheckout(hook.result, { expectedOrderId: orderA.id });
  mocks.processSale.mockResolvedValueOnce({ success: false, code: 'LOCAL_COMMIT_UNCERTAIN', retryable: false });
  await act(async () => {
    await hook.result.current.handleProcessOrder({ paymentMethod: 'efectivo', amountPaid: 20 });
  });

  const actor = actorRuntimeController.capture('pos');
  const review = {
    version: 1,
    kind: 'historical_protection',
    orderId: orderA.id,
    ecommerceOrderId: 'order-a',
    licenseIdentity: 'license-a',
    generation: 'historical-generation-a',
    state: 'review_protected',
    financialMode: 'unknown',
    terminalResolution: null,
    protectedAt: new Date().toISOString(),
    protectedByActorKey: 'admin:other-actor',
    protectedByDeviceRef: actor.deviceRef,
    tenantOpaqueId: actor.tenant.opaqueId,
    tenantDatabaseName: actor.tenant.databaseName
  };
  mocks.sales.set(orderA.id, {
    ...mocks.sales.get(orderA.id),
    origin: 'ecommerce',
    ecommerceOrderId: 'order-a',
    ecommerceLicenseIdentity: 'license-a',
    ecommerceFinancialReviewGeneration: review.generation,
    ecommerceFinancialReviewState: 'review_protected',
    ecommerceFinancialReview: review
  });
  switchToOrder(orderB);

  const startB = await initiateCheckout(hook.result, { expectedOrderId: orderB.id });

  expect(startB).toMatchObject({ success: false, code: 'POS_CHECKOUT_ALREADY_ACTIVE_FOR_ANOTHER_ORDER' });
  expect(mocks.activeState.unlockOrder).not.toHaveBeenCalled();
  expect(mocks.sales.get(orderA.id)).toMatchObject({ isLockedForCheckout: true, checkoutAttemptId });
});

it.each([
  ['valid', {}], ['missing', null],
  ['type', { operationType: 'cash.admin_close' }],
  ['intent ID', { id: 'other-intent' }],
  ['idempotency key', { idempotencyKey: 'other-key' }],
  ['sale ID', { requestPayload: { sale: { local_sale_id: 'other-sale' } } }],
  ['actor', { originActorKey: 'other-actor' }],
  ['tenant', { originTenantOpaqueId: 'other-tenant' }],
  ['device', { originDeviceRef: 'other-device' }],
  ['prepared', { status: 'PREPARED', dispatchAttemptCount: 0 }],
  ['cash session', { cashSessionId: 'other-session' }],
  ['cash station', { cashStationId: 'other-station' }],
  ['invalid hash', { requestHash: 'invalid' }]
])('allows checkout B only with recoverable FIN01 evidence for A (%s)', async (scenario, overrides) => {
  vi.stubGlobal('crypto', webcrypto);
  const orderA = makeOrder({ isSaved: false, tableData: null });
  const orderB = makeOrder({ id: 'order-b' });
  setOrders([orderA, orderB]);
  const deps = makeDeps();
  const hook = renderHook(() => usePosCheckout(deps.args));
  const { checkoutAttemptId } = await initiateCheckout(hook.result);
  deps.modal.activeModal = 'payment';
  hook.rerender();
  const isAttemptA = hook.result.current.isCurrentPaymentAttempt;
  expect(isAttemptA()).toBe(true);
  const financialIntentId = 'intent-a';
  const financialIdempotencyKey = 'key-a';

  mocks.processSale.mockImplementationOnce(async () => {
    const persisted = mocks.sales.get(orderA.id);
    mocks.sales.set(orderA.id, {
      ...persisted,
      ...checkoutAttemptFields(persisted, checkoutAttemptId, actorRuntimeController.capture('pos'), persisted.lockedAt),
      checkoutFinancialIntentId: financialIntentId,
      checkoutFinancialIdempotencyKey: financialIdempotencyKey
    });
    if (overrides) {
      const actor = actorRuntimeController.capture('pos');
      const operationType = 'sale.cashier';
      const requestPayload = { sale: { local_sale_id: orderA.id }, items: [], payments: [] };
      const cashSessionId = 'cash-a';
      const cashStationId = 'station-a';
      const evidence = await financialRequestHashV1({
        operationType, request: requestPayload, actorKey: actor.actorKey, cashSessionId, cashStationId
      });
      mocks.intents.set(financialIntentId, {
        id: financialIntentId, idempotencyKey: financialIdempotencyKey,
        ledgerVersion: 1, requestContractVersion: 1, operationType, requestPayload,
        status: 'PENDING_RECEIPT', dispatchAttemptCount: 1, firstDispatchAt: '2026-07-11T12:00:00Z', lastDispatchAt: '2026-07-11T12:00:00Z',
        originActorKey: actor.actorKey, originActorType: actor.actorType, originActorId: actor.actorId,
        originActorSessionId: actor.sessionId, originActorGeneration:actor.generation, originTenantOpaqueId: actor.tenant.opaqueId,
        originTenantDatabaseName: actor.tenant.databaseName, originDeviceRef: actor.deviceRef,
        cashSessionId, cashStationId, ...evidence, ...overrides
      });
    }
    return {
      success: false, code: 'CLOUD_COMMIT_UNCERTAIN', saleId: orderA.id,
      financialIntentId, financialIdempotencyKey, retryable: false
    };
  });

  await act(async () => {
    await hook.result.current.handleProcessOrder({ paymentMethod: 'efectivo', amountPaid: 20 });
  });
  switchToOrder(orderB);
  const startB = await initiateCheckout(hook.result, { expectedOrderId: orderB.id });
  if (scenario === 'valid') {
    expect(startB).toMatchObject({ success: true, orderId: orderB.id });
    hook.rerender();
    expect(isAttemptA()).toBe(false);
    expect(hook.result.current.isCurrentPaymentAttempt()).toBe(true);
    deps.modal.closeModal.mockClear();
    await act(async () => {
      await expect(hook.result.current.handlePaymentModalClose({
        expectedOrderId: orderA.id, expectedCheckoutAttemptId: checkoutAttemptId
      })).resolves.toMatchObject({ staleAttempt: true });
    });
    expect(deps.modal.closeModal).not.toHaveBeenCalled();
  } else {
    expect(startB).toMatchObject({ code: 'POS_CHECKOUT_ALREADY_ACTIVE_FOR_ANOTHER_ORDER' });
  }
  expect(mocks.activeState.unlockOrder).not.toHaveBeenCalled();
  expect(mocks.sales.get(orderA.id)).toMatchObject({
    isLockedForCheckout: true, checkoutAttemptId, checkoutFinancialIntentId: financialIntentId
  });
});

it('verifies the original Local sale after an unavailable read without executing a second sale', async () => {
  setOrders([makeOrder({ isSaved: false, tableData: null })]);
  const deps = makeDeps();
  const hook = renderHook(() => usePosCheckout(deps.args));
  const { checkoutAttemptId } = await initiateCheckout(hook.result);
  const actorKey = actorRuntimeController.capture('pos').actorKey;
  configureActorOperationalPersistence({ db, stores: STORES });
  mocks.processSale.mockImplementationOnce(async () => {
    mocks.sales.set('order-a', {
      ...mocks.sales.get('order-a'), status: 'closed', isLockedForCheckout: false,
      checkoutActorKey: actorKey, checkoutAttemptId, localCheckoutAttemptId: checkoutAttemptId,
      localCommitBinding: { actorKey }, folio: 'F-1', cloudShadowMessageContractVersion: 1
    });
    mocks.logs = [{ saleId: 'order-a', status: 'COMPLETED', type: 'SALE' }];
    mocks.salesUnavailable = true;
    return { success: false, code: 'LOCAL_COMMIT_UNCERTAIN', retryable: false };
  });
  await act(async () => {
    await hook.result.current.handleProcessOrder({ paymentMethod: 'efectivo', amountPaid: 20 });
  });
  await expect(initiateCheckout(hook.result)).resolves.toMatchObject({ code: 'CHECKOUT_RECOVERY_STORAGE_UNAVAILABLE' });
  expect(mocks.activeState.unlockOrder).not.toHaveBeenCalled();
  mocks.salesUnavailable = false;
  await expect(initiateCheckout(hook.result)).resolves.toMatchObject({
    success: true, code: 'CHECKOUT_RECOVERED_COMMITTED', saleId: 'order-a', folio: 'F-1'
  });
  expect(mocks.processSale).toHaveBeenCalledTimes(1);
  expect(mocks.persistShadowMessageForCommittedLocalSale).toHaveBeenCalledWith(expect.objectContaining({
    id: 'order-a', cloudShadowMessageContractVersion: 1
  }));
  expect(mocks.activeState.removeOrder).toHaveBeenCalledWith('order-a');
});

describe('direct FIN01 BLOCKED commercial continuity', () => {
  const makeBlockedIntent = async ({order, actor, ...overrides}) => {
    const operationType = 'sale.cashier';
    const requestPayload = {sale:{local_sale_id:order.id},items:[],payments:[]};
    const cashSessionId = 'cash-a';
    const cashStationId = 'station-a';
    const evidence = await financialRequestHashV1({operationType,request:requestPayload,actorKey:actor.actorKey,cashSessionId,cashStationId});
    return {
      id:'intent-blocked',idempotencyKey:'key-blocked',ledgerVersion:1,requestContractVersion:1,
      operationType,requestPayload,status:'BLOCKED',dispatchAttemptCount:1,
      firstDispatchAt:'2026-12-23T13:40:00Z',lastDispatchAt:'2026-12-23T13:40:00Z',
      lastReceiptStatus:'BLOCKED',originActorKey:actor.actorKey,originActorType:actor.actorType,originActorId:actor.actorId,
      originActorSessionId:actor.sessionId,originActorGeneration:actor.generation,
      originTenantOpaqueId:actor.tenant.opaqueId,originTenantDatabaseName:actor.tenant.databaseName,
      originDeviceRef:actor.deviceRef,cashSessionId,cashStationId,...evidence,...overrides
    };
  };

  const populate = ({order,attemptId,actor,intent, historicalGeneration}) => {
    const bound = {...order,status:'open',isLockedForCheckout:true,checkoutDraft:true,
      ...checkoutAttemptFields(order,attemptId,actor,'2026-12-23T13:40:00Z'),
      ...(historicalGeneration === undefined ? {} : {checkoutActorGeneration:historicalGeneration,checkoutContinuityVersion:null}),
      checkoutFinancialIntentId:'intent-blocked',checkoutFinancialIdempotencyKey:'key-blocked'};
    mocks.sales.set(order.id,bound);
    mocks.intents.set('intent-blocked',intent);
    return bound;
  };

  it.each([
    ['valid',{},true],
    ['wrong-device',{originDeviceRef:'wrong'},false],
    ['wrong-actor',{originActorKey:'wrong'},false],
    ['wrong-tenant',{originTenantOpaqueId:'wrong'},false],
    ['wrong-hash',{requestHash:'wrong'},false],
    ['wrong-generation',{originActorGeneration:-1},false],
    ['zero-dispatch',{dispatchAttemptCount:0},false],
    ['no-last-dispatch',{lastDispatchAt:null},false],
    ['exact-rollback',{lastReceiptStatus:'SERVER_ROLLBACK'},false],
    ['conflict',{status:'CONFLICT',lastReceiptStatus:'CONFLICT'},true],
    ['response-payload',{responsePayload:{success:true}},false]
  ])('parks deterministic direct failure only with durable evidence (%s)',async (_case,overrides,parked) => {
    vi.stubGlobal('crypto',webcrypto);
    const {countCommercialOrders}=await import('../../../services/financial/checkoutAttemptRecovery');
    const order=makeOrder({id:'sal_blocked',isSaved:false,tableData:null});
    setOrders([order]);
    const deps=makeDeps();
    const hook=renderHook(()=>usePosCheckout(deps.args));
    const {checkoutAttemptId}=await initiateCheckout(hook.result,{expectedOrderId:order.id});
    deps.modal.activeModal='payment';hook.rerender();
    const actor=actorRuntimeController.capture('pos');
    const intent=await makeBlockedIntent({order,actor,...overrides});
    mocks.processSale.mockImplementationOnce(async()=>{
      populate({order:mocks.sales.get(order.id),attemptId:checkoutAttemptId,actor,intent});
      return {success:false,errorType:'CLOUD_CASHIER_FAILED',code:'P0001',message:'LOYALTY_REDEMPTION_LIMIT_EXCEEDED'};
    });
    let result;
    await act(async()=>{result=await hook.result.current.handleProcessOrder({paymentMethod:'efectivo',amountPaid:20});});
    expect(result.success).toBe(false);
    expect(Boolean(result.commerciallyParked)).toBe(parked);
    expect(countCommercialOrders(mocks.activeState.activeOrders)).toBe(parked?0:1);
    expect(mocks.sales.get(order.id).checkoutParkedAttemptId).toBe(parked?checkoutAttemptId:null);
    expect(mocks.sales.get(order.id).isLockedForCheckout).toBe(true);
    expect(mocks.intents.get(intent.id)).toEqual(intent);
    expect(mocks.activeState.unlockOrder).not.toHaveBeenCalled();
    expect(mocks.processSale).toHaveBeenCalledTimes(1);
    if (parked) {
      const next=makeOrder({id:'sal_next',isSaved:false,tableData:null});
      switchToOrder(next);
      expect(await initiateCheckout(hook.result,{expectedOrderId:next.id})).toMatchObject({success:true,orderId:next.id});
      expect(mocks.sales.get(order.id)).toMatchObject({checkoutParkedAttemptId:checkoutAttemptId,isLockedForCheckout:true});
      expect(mocks.processSale).toHaveBeenCalledTimes(1);
    }
  });

  it('does not park if the durable BLOCKED status changes during evidence inspection', async () => {
    vi.stubGlobal('crypto',webcrypto);
    const order=makeOrder({id:'sal_race',isSaved:false,tableData:null});
    setOrders([order]);
    const deps=makeDeps();
    const hook=renderHook(()=>usePosCheckout(deps.args));
    const {checkoutAttemptId}=await initiateCheckout(hook.result,{expectedOrderId:order.id});
    deps.modal.activeModal='payment';hook.rerender();
    const actor=actorRuntimeController.capture('pos');
    const intent=await makeBlockedIntent({order,actor});
    const gate=createDeferred();
    mocks.processSale.mockImplementationOnce(async()=>{
      populate({order:mocks.sales.get(order.id),attemptId:checkoutAttemptId,actor,intent});
      mocks.intentReadGate=gate.promise;
      return {success:false,errorType:'CLOUD_CASHIER_FAILED',code:'P0001',message:'LOYALTY_REDEMPTION_LIMIT_EXCEEDED'};
    });
    let pending;
    await act(async()=>{pending=hook.result.current.handleProcessOrder({paymentMethod:'efectivo',amountPaid:20});});
    await waitFor(()=>expect(mocks.intentReadGate).toBeNull());
    const changed={...intent,status:'CONFLICT',lastReceiptStatus:'CONFLICT'};
    mocks.intents.set(intent.id,changed);
    let result;
    await act(async()=>{gate.resolve();result=await pending;});
    expect(result.commerciallyParked).toBeUndefined();
    expect(mocks.sales.get(order.id)).toMatchObject({isLockedForCheckout:true,checkoutParkedAttemptId:null});
    expect(mocks.intents.get(intent.id)).toEqual(changed);
    expect(mocks.activeState.unlockOrder).not.toHaveBeenCalled();
    expect(mocks.processSale).toHaveBeenCalledTimes(1);
  });

  it.each(['valid','duplicate','wrong-generation','wrong-device'])('parks a historical direct rejection only during authorized verification (%s)',async scenario=>{
    vi.stubGlobal('crypto',webcrypto);
    const {countCommercialOrders}=await import('../../../services/financial/checkoutAttemptRecovery');
    const actor=actorRuntimeController.capture('pos');
    const order=makeOrder({id:'sal_historical',isSaved:false,tableData:null,isLockedForCheckout:true});
    const generation=actor.generation-1;
    const intent=await makeBlockedIntent({order,actor,originActorGeneration:scenario==='wrong-generation'?generation-1:generation,
      ...(scenario==='wrong-device'?{originDeviceRef:'foreign-device'}:{})});
    const row=populate({order,attemptId:'historic-attempt',actor,intent,historicalGeneration:generation});
    if(scenario==='duplicate') mocks.intents.set('duplicate',{...intent,id:'duplicate',idempotencyKey:'other-key'});
    setOrders([row]);
    const deps=makeDeps();
    const hook=renderHook(()=>usePosCheckout(deps.args));
    const result=await initiateCheckout(hook.result,{expectedOrderId:order.id});
    expect(result.success).toBe(false);
    expect(Boolean(result.commerciallyParked)).toBe(scenario==='valid');
    expect(countCommercialOrders(mocks.activeState.activeOrders)).toBe(scenario==='valid'?0:1);
    expect(mocks.sales.get(order.id)).toEqual({...row,checkoutParkedAttemptId:scenario==='valid'?'historic-attempt':null});
    expect(mocks.intents.get(intent.id)).toEqual(intent);
    expect(mocks.activeState.unlockOrder).not.toHaveBeenCalled();
    expect(mocks.processSale).not.toHaveBeenCalled();
  });
  // R0 diagnostic only. The desired invariant is intentionally red on BASE.
  it.each([
    ['cloud conflict cashier', 'sale.cashier', 'CONFLICT', 'CONFLICT', 'normal', 'efectivo', true],
    ['cloud conflict inventory cashier', 'sale.cashier_inventory', 'CONFLICT', 'CONFLICT', 'normal', 'tarjeta', true],
    ['cloud conflict credit', 'sale.credit', 'CONFLICT', 'CONFLICT', 'normal', 'fiado', true],
    ['cloud conflict mixed ordinary', 'sale.cashier_inventory', 'CONFLICT', 'CONFLICT', 'normal', 'mixed', true],
    ['cloud pending unexpected error', 'sale.cashier_inventory', 'PENDING_RECEIPT', 'PENDING_RECEIPT', 'throw', 'transferencia', true],
    ['cloud blocked generic error', 'sale.cashier_inventory', 'BLOCKED', 'BLOCKED', 'generic', 'efectivo', true],
    ['cloud pending explicit uncertainty', 'sale.cashier_inventory', 'PENDING_RECEIPT', 'PENDING_RECEIPT', 'uncertain', 'efectivo', true],
    ['cloud confirmed projection pending', 'sale.cashier_inventory', 'COMPLETED', 'COMPLETED', 'uncertain', 'tarjeta', true],
    ['cloud foreign actor conflict', 'sale.cashier', 'CONFLICT', 'CONFLICT', 'foreign', 'efectivo', false],
  ])('R0 direct continuity %s', async (label, operationType, status, receipt, shape, method, shouldPark) => {
    vi.stubGlobal('crypto',webcrypto);
    const {countCommercialOrders}=await import('../../../services/financial/checkoutAttemptRecovery');
    if(operationType==='sale.credit') grantTestActor({permissions:['pos','pos_credit_sales']});
    const order=makeOrder({id:'sal_r0',isSaved:false,tableData:null,...(operationType==='sale.credit'?{customer:{id:'qa-customer'}}:{})});
    setOrders([order]);
    const deps=makeDeps();
    const hook=renderHook(()=>usePosCheckout(deps.args));
    const {checkoutAttemptId}=await initiateCheckout(hook.result,{expectedOrderId:order.id});
    expect(checkoutAttemptId).toBeTruthy();
    deps.modal.activeModal='payment';hook.rerender();
    const actor=actorRuntimeController.capture('pos');
    const requestPayload={sale:{local_sale_id:order.id,...(operationType==='sale.credit'?{customer_id:'qa-customer',total:20,amount_paid:0,balance_due:20,payment_method:'credit'}:{})},items:[],payments:[],...(operationType==='sale.credit'?{customer_id:'qa-customer'}:{})};
    const cashSessionId='cash-a', cashStationId='station-a';
    const originActorKey=shape==='foreign'?'admin:foreign':actor.actorKey;
    const evidence=await financialRequestHashV1({operationType,request:requestPayload,actorKey:originActorKey,cashSessionId,cashStationId});
    const intent=await makeBlockedIntent({order,actor,operationType,requestPayload,status,lastReceiptStatus:receipt,originActorKey,...evidence,
      ...(status==='COMPLETED'?{projectionStatus:'PENDING',responsePayload:{sale:{id:'remote-a'}}}:{})});
    let bound;
    mocks.processSale.mockImplementationOnce(async()=>{
      bound=populate({order:mocks.sales.get(order.id),attemptId:checkoutAttemptId,actor,intent});
      if(shape==='throw')throw new Error('R0 injected service exception after dispatch');
      if(shape==='generic')return {success:false,errorType:'UNEXPECTED_ERROR',message:'R0 generic failure'};
      if(shape==='uncertain')return {success:false,saleId:order.id,code:'CLOUD_COMMIT_UNCERTAIN',financialIntentId:intent.id,financialIdempotencyKey:intent.idempotencyKey,retryable:false};
      return {success:false,errorType:'CLOUD_CASHIER_FAILED',code:'IDEMPOTENCY_CONFLICT',message:'IDEMPOTENCY_CONFLICT'};
    });
    let result;
    await act(async()=>{result=await hook.result.current.handleProcessOrder({paymentMethod:method,amountPaid:operationType==='sale.credit'?0:20,...(operationType==='sale.credit'?{dueDate:'2099-12-31',balanceDue:20,customerId:'qa-customer'}:{}),...(method==='mixed'?{ordinaryCloudMixed:true,payments:[{method:'cash',amount:'10'},{method:'card',amount:'10'}]}:{})});});
    const persisted=mocks.sales.get(order.id);
    expect(result.success).toBe(false);
    expect(persisted.isLockedForCheckout).toBe(true);
    expect(mocks.intents.get(intent.id)).toEqual(intent);
    expect(mocks.activeState.unlockOrder).not.toHaveBeenCalled();
    expect(mocks.processSale).toHaveBeenCalledTimes(1);
    const count=countCommercialOrders(mocks.activeState.activeOrders);
    // Artificially select B to isolate the in-memory snapshot fence even when the slot was not freed.
    const next=makeOrder({id:'sal_r0_b',isSaved:false,tableData:null});
    switchToOrder(next);
    const start=await initiateCheckout(hook.result,{expectedOrderId:next.id});
    console.info('R0 OBSERVED',JSON.stringify({label,count,marker:persisted.checkoutParkedAttemptId===checkoutAttemptId,secondStart:!!start.success,secondCode:start.code??null}));
    expect({count,parked:persisted.checkoutParkedAttemptId===checkoutAttemptId,secondStart:start.success===true})
      .toEqual({count:shouldPark?0:1,parked:shouldPark,secondStart:shouldPark});
  });

  it('R0 Local recovered storage with confirmed sale still prevents independent checkout',async()=>{
    const order=makeOrder({id:'sal_r0_local',isSaved:false,tableData:null});
    setOrders([order]);
    const deps=makeDeps();const hook=renderHook(()=>usePosCheckout(deps.args));
    const {checkoutAttemptId}=await initiateCheckout(hook.result);
    const actor=actorRuntimeController.capture('pos');
    configureActorOperationalPersistence({db,stores:STORES});
    mocks.processSale.mockImplementationOnce(async()=>{
      mocks.sales.set(order.id,{...mocks.sales.get(order.id),status:'closed',isLockedForCheckout:false,checkoutActorKey:actor.actorKey,
        checkoutAttemptId,localCheckoutAttemptId:checkoutAttemptId,localCommitBinding:{actorKey:actor.actorKey,sessionId:actor.sessionId,deviceRef:actor.deviceRef,tenant:actor.tenant},folio:'QA-1'});
      mocks.logs=[{saleId:order.id,status:'COMPLETED',type:'SALE'}];
      mocks.salesUnavailable=true;
      return {success:false,code:'LOCAL_COMMIT_UNCERTAIN',retryable:false,saleId:order.id};
    });
    await act(async()=>{await hook.result.current.handleProcessOrder({paymentMethod:'efectivo',amountPaid:20});});
    expect(mocks.processSale).toHaveBeenCalledTimes(1);
    // Only restore access. Do not fabricate a rollback or unlock A.
    mocks.salesUnavailable=false;
    const next=makeOrder({id:'sal_r0_local_b',isSaved:false,tableData:null});
    switchToOrder(next);
    const start=await initiateCheckout(hook.result,{expectedOrderId:next.id});
    console.info('R0 OBSERVED',JSON.stringify({label:'local storage restored',secondStart:!!start.success,secondCode:start.code??null,committed:mocks.sales.get(order.id).status}));
    expect(mocks.sales.get(order.id)).toMatchObject({status:'closed',folio:'QA-1'});
    expect(mocks.processSale).toHaveBeenCalledTimes(1);
    expect(start.success).toBe(true);
  });

  it.each(['future','new-session','legacy','lease','wrong-device','wrong-actor'])('R1 explicit verification after reload only parks the new bound review (%s)',async scenario=>{
    vi.stubGlobal('crypto',webcrypto);
    const actor=actorRuntimeController.capture('pos');
    const order=makeOrder({id:'sal_r1_reload',isSaved:false,tableData:null,isLockedForCheckout:true});
    const intent=await makeBlockedIntent({order,actor,status:'CONFLICT',lastReceiptStatus:'CONFLICT',
      ...(scenario==='lease'?{recoveryLeaseId:'live',recoveryLeaseUntil:new Date(Date.now()+60000).toISOString()}:{}),
      ...(scenario==='wrong-device'?{originDeviceRef:'different'}:{})});
    const row=populate({order,attemptId:'original-attempt',actor,intent});
    if(scenario==='legacy')row.checkoutContinuityVersion=null;
    if(scenario==='new-session') grantTestActor({permissions:['pos'],sessionId:'replacement-session'});
    if(scenario==='wrong-actor') grantTestActor({permissions:['pos'],actorId:'different-actor'});
    setOrders([row]);configureActorOperationalPersistence({db,stores:STORES});
    const deps=makeDeps();const hook=renderHook(()=>usePosCheckout(deps.args));
    const result=await initiateCheckout(hook.result,{expectedOrderId:order.id});
    expect(Boolean(result.commerciallyParked)).toBe(['future','new-session'].includes(scenario));
    expect(mocks.sales.get(row.id).checkoutParkedAttemptId).toBe(['future','new-session'].includes(scenario)?'original-attempt':null);
    expect(mocks.sales.get(row.id).isLockedForCheckout).toBe(true);
    expect(mocks.processSale).not.toHaveBeenCalled();
    expect(mocks.intents.get(intent.id)).toEqual(intent);
  });

  it('R1.1 tracks the entire explicit verification while the durable intent read waits', async () => {
    vi.stubGlobal('crypto', webcrypto);
    const actor = actorRuntimeController.capture('pos');
    const order = makeOrder({ id: 'sal_r11_verify', isSaved: false, tableData: null, isLockedForCheckout: true });
    const intent = await makeBlockedIntent({ order, actor, status: 'CONFLICT', lastReceiptStatus: 'CONFLICT' });
    const row = populate({ order, attemptId: 'attempt-r11', actor, intent });
    setOrders([row]);
    configureActorOperationalPersistence({ db, stores: STORES });
    const hook = renderHook(() => usePosCheckout(makeDeps().args));
    const gate = createDeferred();
    mocks.intentReadGate = gate.promise;
    let verification;
    await act(async () => { verification = hook.result.current.handleInitiateCheckout({ expectedOrderId: row.id }); });
    try {
      await waitFor(() => expect(getPendingActorOperations()).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'checkout.verify' })])));
      expect(() => assertActorSessionCanClose({ tenant: actor.tenant, actorKey: actor.actorKey })).toThrow('ACTOR_HANDOFF_PENDING_OPERATIONS');
    } finally {
      gate.resolve();
      await act(async () => { await verification; });
    }
    expect(getPendingActorOperations()).toHaveLength(0);
    expect(mocks.processSale).not.toHaveBeenCalled();
  });

  it('R1 unexpected failure after a confirmed Local commit preserves receipt identity and permits new checkout',async()=>{
    const order=makeOrder({id:'sal_local_throw',isSaved:false,tableData:null});
    setOrders([order]);
    const deps=makeDeps();const hook=renderHook(()=>usePosCheckout(deps.args));
    const {checkoutAttemptId}=await initiateCheckout(hook.result);
    const actor=actorRuntimeController.capture('pos');
    configureActorOperationalPersistence({db,stores:STORES});
    mocks.processSale.mockImplementationOnce(async()=>{
      mocks.sales.set(order.id,{...mocks.sales.get(order.id),status:'closed',isLockedForCheckout:false,checkoutActorKey:actor.actorKey,
        checkoutAttemptId,localCheckoutAttemptId:checkoutAttemptId,localCommitBinding:{actorKey:actor.actorKey,sessionId:actor.sessionId,deviceRef:actor.deviceRef,tenant:actor.tenant},folio:'QA-LOCAL-THROW'});
      mocks.logs=[{saleId:order.id,status:'COMPLETED',type:'SALE'}];
      throw new Error('R1 unexpected error after local commit');
    });
    await act(async()=>{await hook.result.current.handleProcessOrder({paymentMethod:'efectivo',amountPaid:20});});
    expect(mocks.sales.get(order.id)).toMatchObject({status:'closed',checkoutAttemptId,folio:'QA-LOCAL-THROW'});
    const next=makeOrder({id:'sal_local_throw_b',isSaved:false,tableData:null});
    switchToOrder(next);
    expect(await initiateCheckout(hook.result,{expectedOrderId:next.id})).toMatchObject({success:true,orderId:next.id});
    expect(mocks.processSale).toHaveBeenCalledTimes(1);
    expect(mocks.sales.get(order.id)).toMatchObject({status:'closed',checkoutAttemptId,folio:'QA-LOCAL-THROW'});
  });

});
