// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { grantTestActor } from '../../services/auth/__tests__/actorAccessTestHarness';

const mocks = vi.hoisted(() => ({
  appState: null,
  activeState: null,
  features: null,
  pos: null,
  posSearch: null,
  tablesCount: null,
  tables: null,
  layaway: null,
  sales: new Map(),
  intents: new Map(),
  logs: [],
  processSale: vi.fn(),
  fefo: vi.fn(),
  showConfirmModal: vi.fn(),
  showMessageModal: vi.fn(),
  broadcastDBChange: vi.fn()
}));

vi.mock('../../store/useAppStore', () => ({
  useAppStore: Object.assign(
    (selector) => selector(mocks.appState),
    { getState: () => mocks.appState }
  )
}));

vi.mock('../../hooks/pos/useActiveOrders', () => ({
  useActiveOrders: Object.assign(
    (selector) => selector(mocks.activeState),
    {
      getState: () => mocks.activeState,
      setState: (partial) => {
        const next = typeof partial === 'function' ? partial(mocks.activeState) : partial;
        mocks.activeState = { ...mocks.activeState, ...next };
      }
    }
  )
}));

vi.mock('../../hooks/useFeatureConfig', () => ({ useFeatureConfig: () => mocks.features }));
vi.mock('../../hooks/pos/usePosPage', () => ({ usePosPage: () => mocks.pos }));
vi.mock('../../hooks/pos/usePosSearch', () => ({ usePosSearch: () => mocks.posSearch }));
vi.mock('../../hooks/pos/useActiveTablesCount', () => ({ useActiveTablesCount: () => mocks.tablesCount }));
vi.mock('../../hooks/pos/useTableManagement', () => ({ useTableManagement: () => mocks.tables }));
vi.mock('../../hooks/pos/useLayawayFlow', () => ({ useLayawayFlow: () => mocks.layaway }));
vi.mock('../../hooks/useDismissibleHistoryLayer', () => ({
  useDismissibleHistoryLayer: ({ onDismiss }) => onDismiss
}));
vi.mock('../../hooks/scanner/usePhysicalBarcodeScanner', () => ({
  usePhysicalBarcodeScanner: () => ({ reset: vi.fn() })
}));

vi.mock('../../services/db/dexie', () => ({
  STORES: { SALES: 'sales', MENU: 'menu', FINANCIAL_INTENTS: 'intents', TRANSACTION_LOG: 'transaction_log' },
  db: {
    transaction: vi.fn(async (...args) => args.at(-1)()),
    table: vi.fn((name) => ({
      bulkGet: vi.fn(async (ids) => ids.map(() => undefined)),
      get: vi.fn(async (id) => (name === 'intents' ? mocks.intents : mocks.sales).get(id) || null),
      filter: (predicate) => ({
        toArray: async () => (name === 'transaction_log' ? mocks.logs : [...mocks.sales.values()]).filter(predicate)
      }),
      update: vi.fn(async (id, changes) => {
        const current = mocks.sales.get(id);
        if (!current) return 0;
        mocks.sales.set(id, { ...current, ...changes });
        return 1;
      })
    }))
  }
}));

vi.mock('../../services/products/productCatalogEvents', () => ({ broadcastDBChange: mocks.broadcastDBChange }));
vi.mock('../../services/utils', () => ({
  showConfirmModal: mocks.showConfirmModal,
  showMessageModal: mocks.showMessageModal
}));
vi.mock('../../services/sales/fefoSaleValidation', () => ({
  validateFefoSelectionBeforeCheckout: mocks.fefo
}));
vi.mock('../../hooks/restaurant/useRestaurantOrderCloudStatus', () => ({
  getRestaurantOrderCloudStatusSnapshot: vi.fn().mockResolvedValue({ skipped: true })
}));
vi.mock('../../services/restaurant/restaurantOrderReconciliation', () => ({
  reconcileCartWithCancelledRestaurantItems: vi.fn(() => ({
    hasUnmatchedCancelledItems: false,
    hasRemovableCancelledItems: false,
    kept: [],
    removed: [],
    removedCount: 0
  }))
}));
vi.mock('../../services/restaurant/restaurantOrderCheckoutClose', () => ({
  closeRestaurantCloudOrderAfterSuccessfulPayment: vi.fn().mockResolvedValue({ success: true, skipped: true }),
  retryPendingRestaurantCloudOrderCloses: vi.fn().mockResolvedValue({ success: true, skipped: true })
}));
vi.mock('../../services/sync/syncConstants', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    isCloudSalesCashierEnabled: () => false,
    isCloudSalesCreditEnabled: () => false,
    isRestaurantOrdersCloudEnabled: () => false
  };
});
vi.mock('../../services/salesService', () => ({ processSale: mocks.processSale }));
vi.mock('../../services/salesCloud/salesCloudShadowService', () => ({
  salesCloudShadowService: { persistShadowMessageForCommittedLocalSale: vi.fn() }
}));

vi.mock('../../components/pos/ProductMenu', () => ({ default: () => null }));
vi.mock('../../components/pos/OrderSummary', () => ({
  default: ({ onOpenPayment }) => <button type="button" onClick={onOpenPayment}>Iniciar cobro</button>
}));
vi.mock('../../components/pos/MobilePosCart', () => ({ default: () => null }));
vi.mock('../../components/pos/PosToast', () => ({ default: () => null }));
vi.mock('../../components/pos/PosFloatingBar', () => ({ default: () => null }));
vi.mock('../../components/pos/OrderTabs', () => ({ default: () => null }));
vi.mock('../../components/pos/TablesView', () => ({ default: () => null }));
vi.mock('../../components/pos/SplitBillModal', () => ({ default: () => null }));
vi.mock('../../components/scanner/ScannerModal', () => ({ default: () => null }));
vi.mock('../../components/common/PaymentModal', () => ({ default: () => null }));
vi.mock('../../components/common/QuickCajaModal', () => ({ default: () => null }));
vi.mock('../../components/pos/LayawayModal', () => ({ default: () => null }));

import PosPage from '../PosPage';

const makeOrder = () => ({
  id: 'order-rx',
  status: 'open',
  items: [{ id: 'controlled-product', name: 'Producto controlado', quantity: 1, price: 65, requiresPrescription: true }],
  total: 65,
  isSaved: true,
  createdAt: '2026-12-01T12:00:00.000Z'
});

beforeEach(() => {
  grantTestActor({ permissions: ['pos'] });
  vi.clearAllMocks();
  mocks.sales.clear();
  mocks.intents.clear();
  mocks.logs = [];
  mocks.appState = {
    licenseDetails: { valid: true },
    companyProfile: { name: 'Lanzo' },
    enableMultipleOrders: false
  };
  mocks.features = {
    activeRubros: ['farmacia'],
    hasLabFields: true,
    hasTables: false,
    hasLayaway: false,
    hasCashSession: false
  };
  const order = makeOrder();
  mocks.activeState = {
    currentOrderId: order.id,
    activeOrders: new Map([[order.id, order]]),
    pendingInventoryResolutions: new Map(),
    isCurrentOrderLocked: false,
    createOrder: vi.fn(),
    loadOrdersFromDB: vi.fn().mockResolvedValue(undefined),
    addMultipleScannedProducts: vi.fn(),
    switchOrder: vi.fn(),
    cancelOrder: vi.fn(),
    updateOrderItems: vi.fn(),
    updateOrder: vi.fn((orderId, patch) => {
      const current = mocks.activeState.activeOrders.get(orderId);
      if (!current) return false;
      mocks.activeState.activeOrders.set(orderId, { ...current, ...patch });
      return true;
    }),
    saveOrderAsOpen: vi.fn().mockResolvedValue({ success: true }),
    lockOrderForCheckout: vi.fn(async (orderId, { checkoutAttemptId } = {}) => {
      const current = mocks.activeState.activeOrders.get(orderId);
      if (!current || current.isLockedForCheckout) return { success: false, reason: 'already_locked' };
      const locked = {
        ...current,
        isLockedForCheckout: true,
        checkoutAttemptId,
        lockedAt: '2026-12-01T12:01:00.000Z'
      };
      mocks.activeState.activeOrders.set(orderId, locked);
      mocks.sales.set(orderId, { ...locked });
      mocks.activeState.isCurrentOrderLocked = true;
      return { success: true };
    }),
    unlockOrder: vi.fn(async (orderId, { expectedAttemptId } = {}) => {
      const current = mocks.activeState.activeOrders.get(orderId);
      if (!current) return { success: false, reason: 'missing_order' };
      if (expectedAttemptId && expectedAttemptId !== current.checkoutAttemptId) {
        return { success: false, reason: 'stale_attempt' };
      }
      if (current.checkoutFinancialIntentId || current.checkoutFinancialIdempotencyKey) {
        return { success: false, reason: 'financial_attempt_linked' };
      }
      const unlocked = { ...current, isLockedForCheckout: false, checkoutAttemptId: null, lockedAt: null };
      mocks.activeState.activeOrders.set(orderId, unlocked);
      const durable = mocks.sales.get(orderId);
      if (durable) mocks.sales.set(orderId, {
        ...durable,
        isLockedForCheckout: false,
        checkoutAttemptId: null,
        lockedAt: null
      });
      mocks.activeState.isCurrentOrderLocked = false;
      return { success: true };
    }),
    rotateCurrentOrderForNewSaleAttempt: vi.fn(() => ({ success: true, rotated: false })),
    removeOrder: vi.fn(async (orderId) => {
      mocks.activeState.activeOrders.delete(orderId);
      return { success: true };
    }),
    ensureOrderCreationTimestamp: vi.fn((orderId) => mocks.activeState.activeOrders.get(orderId)?.createdAt || null)
  };
  mocks.pos = {
    activeOrderId: order.id,
    order: order.items,
    customer: null,
    cajaActual: { estado: 'abierta' },
    aperturaPendiente: null,
    cashActor: null,
    isCloudCash: false,
    isCloudCashReadOnly: false,
    total: 65,
    totalItemsCount: 1,
    toastMsg: '',
    verifySessionIntegrity: vi.fn().mockResolvedValue(true),
    abrirCaja: vi.fn().mockResolvedValue(true),
    asegurarCajaAbierta: vi.fn().mockResolvedValue({ estado: 'abierta' }),
    clearCurrentOrder: vi.fn()
  };
  mocks.posSearch = {
    menuVisual: [{ id: 'controlled-product', name: 'Producto controlado', price: 65, requiresPrescription: true }],
    categories: [],
    activeCategoryId: null,
    searchTerm: '',
    pharmacyFilters: {},
    isSearchActive: false,
    searchFailed: false,
    hasOutOfStockItems: false,
    hasExpiredItems: false,
    hasMore: false,
    isLoadingInitial: false,
    catalogUnavailable: false,
    isLoadingNextPage: false,
    activeViewKey: 'all',
    savedScrollPosition: 0,
    setSearchTerm: vi.fn(),
    setPharmacyFilters: vi.fn(),
    handleSelectCategory: vi.fn(),
    loadNextPage: vi.fn(),
    saveScrollPosition: vi.fn(),
    refreshOutOfStock: vi.fn().mockResolvedValue(undefined)
  };
  mocks.tablesCount = { activeTablesCount: 0, kitchenRejectedOpenCount: 0, fetchActiveTablesCount: vi.fn() };
  mocks.tables = {
    handleSaveAsOpen: vi.fn(),
    handleLoadOpenOrder: vi.fn(),
    handleQuickTableAction: vi.fn(),
    handleOpenSplitBill: vi.fn(),
    handleConfirmSplitBill: vi.fn(),
    handleAnnulKitchenRejectedOrder: vi.fn()
  };
  mocks.layaway = { handleInitiateLayaway: vi.fn(), handleConfirmLayaway: vi.fn() };
  mocks.fefo.mockResolvedValue({ blocked: false, warnings: [] });
  mocks.showConfirmModal.mockResolvedValue(true);
  mocks.processSale.mockResolvedValue({ success: true, saleId: 'sale-rx' });
});

afterEach(() => cleanup());

describe('PosPage prescription checkout composition', () => {
  it('releases only the owned prepayment attempt when prescription validation is abandoned and allows continuation', async () => {
    render(<PosPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Iniciar cobro' }));

    await waitFor(() => expect(screen.getByLabelText(/Folio o referencia/)).toBeVisible());
    expect(mocks.activeState.lockOrderForCheckout).toHaveBeenCalledTimes(1);
    const locked = mocks.activeState.activeOrders.get('order-rx');
    expect(locked.isLockedForCheckout).toBe(true);
    expect(locked.checkoutAttemptId).toEqual(expect.any(String));
    expect(mocks.processSale).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));

    await waitFor(() => {
      expect(mocks.activeState.activeOrders.get('order-rx').isLockedForCheckout).toBe(false);
    });
    expect(mocks.activeState.unlockOrder).toHaveBeenCalledTimes(1);
    expect(mocks.activeState.unlockOrder).toHaveBeenCalledWith('order-rx', {
      expectedAttemptId: locked.checkoutAttemptId
    });
    expect(mocks.sales.get('order-rx')).toMatchObject({ status: 'open', isLockedForCheckout: false });
    expect(mocks.sales.get('order-rx').items).toEqual(makeOrder().items);
    expect(mocks.logs).toHaveLength(0);
    expect(mocks.processSale).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByLabelText(/Folio o referencia/)).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Iniciar cobro' }));
    await waitFor(() => expect(screen.getByLabelText(/Folio o referencia/)).toBeVisible());
    expect(mocks.activeState.lockOrderForCheckout).toHaveBeenCalledTimes(2);
    expect(mocks.processSale).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    await waitFor(() => {
      expect(mocks.activeState.activeOrders.get('order-rx').isLockedForCheckout).toBe(false);
    });
    expect(mocks.activeState.unlockOrder).toHaveBeenCalledTimes(2);
  });

  it('keeps the order and prescription modal protected when a financial intent exists', async () => {
    render(<PosPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Iniciar cobro' }));
    await waitFor(() => expect(screen.getByLabelText(/Folio o referencia/)).toBeVisible());

    const locked = mocks.activeState.activeOrders.get('order-rx');
    mocks.sales.set('order-rx', {
      ...mocks.sales.get('order-rx'),
      checkoutFinancialIntentId: 'intent-fixture-pending'
    });

    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));

    await waitFor(() => expect(mocks.sales.get('order-rx').checkoutFinancialIntentId)
      .toBe('intent-fixture-pending'));
    expect(mocks.activeState.unlockOrder).not.toHaveBeenCalled();
    expect(mocks.activeState.activeOrders.get('order-rx')).toMatchObject({
      isLockedForCheckout: true,
      checkoutAttemptId: locked.checkoutAttemptId
    });
    expect(screen.getByLabelText(/Folio o referencia/)).toBeVisible();
    expect(mocks.logs).toHaveLength(0);
    expect(mocks.processSale).not.toHaveBeenCalled();
  });
});
