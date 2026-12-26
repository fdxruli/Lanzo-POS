// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { fireEvent, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  activeState: null,
  appState: null,
  posModalData: null
}));

vi.mock('../../../hooks/pos/useActiveOrders', () => ({
  useActiveOrders: (selector) => selector(mocks.activeState)
}));

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: (selector) => selector(mocks.appState)
}));

vi.mock('../../../services/utils', () => ({
  showMessageModal: vi.fn()
}));

vi.mock('../ProductMenu', () => ({
  default: () => <div data-testid="product-menu" />
}));
vi.mock('../OrderSummary', () => ({
  default: () => <div data-testid="order-summary" />
}));
vi.mock('../EcommercePosConversionPanel', () => ({
  default: () => <div data-testid="ecommerce-conversion-panel" />
}));
vi.mock('../MobilePosCart', () => ({
  default: () => <div data-testid="mobile-cart" />
}));
vi.mock('../PosModals', () => ({
  default: ({ data: modalData }) => {
    mocks.posModalData = modalData;
    return <div data-testid="pos-modals" />;
  }
}));
vi.mock('../PosToast', () => ({
  default: () => <div data-testid="pos-toast" />
}));
vi.mock('../PosFloatingBar', () => ({
  default: () => <div data-testid="floating-bar" />
}));

import PosPageContent from '../PosPageContent';
import { actorRuntimeController } from '../../../services/auth/actorRuntimeController';

const data = {
  activeTablesCount: 0,
  kitchenRejectedOpenCount: 0,
  totalItemsCount: 1,
  menuVisual: [],
  categories: [],
  activeCategoryId: null,
  searchTerm: '',
  hasOutOfStockItems: false,
  hasExpiredItems: false,
  activeOrderId: 'active-order',
  total: 20,
  saleDiscount: { type: 'amount', value: 3, amount: 3, reason: 'Promoción' },
  toastMsg: '',
  order: [],
  customer: null,
  prescriptionItems: [],
  cajaActual: null,
  aperturaPendiente: false,
  cashActor: null,
  isCloudCash: false,
  isCloudCashReadOnly: false
};

const ui = {
  handleSelectCategory: vi.fn(),
  setSearchTerm: vi.fn(),
  openModal: vi.fn(),
  openMobileCart: vi.fn(),
  closeMobileCart: vi.fn(),
  closeModal: vi.fn(),
  isMobileCartOpen: false,
  activeModal: null
};

const actions = {
  handleInitiateCheckout: vi.fn(),
  handleOpenSplitBill: vi.fn(),
  handleInitiateLayaway: vi.fn(),
  handleSaveAsOpen: vi.fn(),
  handleProcessOrder: vi.fn(),
  handlePaymentModalClose: vi.fn(),
  handleConfirmSplitBill: vi.fn(),
  handleQuickCajaSubmit: vi.fn(),
  handleQuickCajaClose: vi.fn(),
  handlePrescriptionConfirm: vi.fn(),
  handleConfirmLayaway: vi.fn(),
  handleLoadOpenOrder: vi.fn(),
  handleQuickTableAction: vi.fn(),
  fetchActiveTablesCount: vi.fn(),
  handleAnnulKitchenRejectedOrder: vi.fn()
};

const setOrder = (origin) => {
  const order = {
    id: 'active-order',
    origin,
    items: [{ id: 'product-1', quantity: 1, price: 20 }]
  };
  mocks.activeState = {
    currentOrderId: order.id,
    activeOrders: new Map([[order.id, order]]),
    createOrder: vi.fn(),
    loadOrdersFromDB: vi.fn().mockResolvedValue(undefined),
    switchOrder: vi.fn(),
    cancelOrder: vi.fn()
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.appState = { enableMultipleOrders: false };
  mocks.posModalData = null;
  setOrder('ecommerce');
});

afterEach(() => cleanup());

describe('PosPageContent ecommerce discount surface', () => {
  it('does not mount the desktop discount panel for an ecommerce order without tables', async () => {
    render(
      <PosPageContent
        data={data}
        ui={ui}
        actions={actions}
        features={{ hasTables: false }}
      />
    );

    expect(await screen.findByTestId('order-summary')).toBeInTheDocument();
    expect(screen.queryByTestId('discount-panel')).not.toBeInTheDocument();
  });

  it('delegates the normal POS discount surface to OrderSummary without mounting a duplicate panel', async () => {
    setOrder(undefined);

    render(
      <PosPageContent
        data={data}
        ui={ui}
        actions={actions}
        features={{ hasTables: false }}
      />
    );

    expect(await screen.findByTestId('order-summary')).toBeInTheDocument();
    expect(screen.queryByTestId('discount-panel')).not.toBeInTheDocument();
    expect(mocks.posModalData.saleDiscount).toEqual(data.saleDiscount);
  });
});

it('shows a protected direct checkout in restaurant mode without showing table tabs', async () => {
  const actor = vi.spyOn(actorRuntimeController, 'getState').mockReturnValue({ actorKey: 'staff:original' });
  const pending = {
    checkoutActorKey: 'staff:original',
    id: 'pending-direct', isSaved: false, checkoutDraft: true, isLockedForCheckout: true,
    checkoutAttemptId: 'attempt-a', checkoutParkedAttemptId: 'attempt-a',
    checkoutFinancialIntentId: 'intent-a', checkoutFinancialIdempotencyKey: 'key-a',
    items: [], total: 20
  };
  try {
    mocks.activeState.activeOrders = new Map([
      [pending.id, pending],
      ['restaurant-order', { id: 'restaurant-order', tableData: 'Mesa de prueba', isSaved: true, items: [] }]
    ]);
    mocks.activeState.currentOrderId = 'restaurant-order';
    render(<PosPageContent data={data} ui={ui} actions={actions} features={{ hasTables: true }} />);
    const tab = await screen.findByRole('button', { name: /Cobro pendiente/i });
    expect(screen.queryByRole('button', { name: /Mesa de prueba/i })).toBeNull();
    fireEvent.click(tab);
    expect(mocks.activeState.switchOrder).toHaveBeenCalledWith(pending.id);
  } finally { actor.mockRestore(); }
});

it.each([undefined, 1])('a different cashier cannot see a protected direct tab (version %s)',async checkoutContinuityVersion=>{
  const actor=vi.spyOn(actorRuntimeController,'getState').mockReturnValue({actorKey:'staff:current'});
  try{
    const parked={id:'sal_foreign',isSaved:false,checkoutDraft:true,isLockedForCheckout:true,checkoutContinuityVersion,
      checkoutActorKey:'staff:original',checkoutAttemptId:'attempt-a',checkoutParkedAttemptId:'attempt-a',checkoutFinancialIntentId:'intent-a',
      checkoutFinancialIdempotencyKey:'key-a',items:[{id:'1',quantity:1}],total:99};
    const current={id:'sal_current',isSaved:false,items:[],total:0};
    mocks.activeState.activeOrders=new Map([[parked.id,parked],[current.id,current]]);
    mocks.activeState.currentOrderId=current.id;
    render(<PosPageContent data={data} ui={ui} actions={actions} features={{hasTables:false}}/>);
    expect(await screen.findByTestId('order-summary')).toBeInTheDocument();
    expect(screen.queryByRole('button',{name:/Cobro pendiente/i})).toBeNull();
    expect(screen.queryByText('$99.00')).toBeNull();
    expect(mocks.activeState.activeOrders.get(parked.id)).toEqual(parked);
  }finally{actor.mockRestore();}
});
