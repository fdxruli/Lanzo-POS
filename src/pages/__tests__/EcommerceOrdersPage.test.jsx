// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({
  state: null,
  loadEcommerceOrders: vi.fn(),
  openEcommerceOrder: vi.fn(),
  refreshEcommerceOrders: vi.fn(),
  setEcommerceOrdersFilter: vi.fn(),
  clearSelectedEcommerceOrder: vi.fn(),
  acceptEcommerceOrder: vi.fn(),
  rejectEcommerceOrder: vi.fn(),
  preparePosDraft: vi.fn(),
  releasePosDraft: vi.fn(),
  getRemoteOrder: vi.fn(),
  claimRemoteDraft: vi.fn(),
  confirmRemoteDraft: vi.fn(),
  protectHistoricalReview: vi.fn(),
  restoreHistoricalReview: vi.fn(),
  reconcileFinancialSale: vi.fn(),
  finalizeReconciled: vi.fn(),
  inspectFinancialState: vi.fn(),
  queryCatalogProduct: vi.fn(),
  verifyCash: vi.fn(),
  openCaja: vi.fn(),
  cashState: null,
  catalogRuntime: { ready: true, runtime: { opaqueId: 'tenant-a', databaseName: 'db-a', generation: 1 } },
  posCatalogItems: [],
  showMessageModal: vi.fn(),
  showConfirmModal: vi.fn(),
  activeState: { activeOrders: new Map(), releaseEcommerceDraft: vi.fn() }
}));

vi.mock('../../hooks/useCaja', () => ({
  useCaja: () => store.cashState
}));

vi.mock('../../services/ecommerce/ecommercePosCashGate', () => ({
  ECOMMERCE_POS_CASH_REQUIRED: 'ECOMMERCE_POS_CASH_REQUIRED',
  verifyEcommercePosPreparationCash: (...args) => store.verifyCash(...args)
}));

vi.mock('../../store/useAppStore', () => ({
  useAppStore: Object.assign(
    (selector) => selector(store.state),
    { getState: () => store.state }
  )
}));

vi.mock('../../services/ecommerce/ecommercePosDraftService', () => ({
  getEcommercePosDraftId: (id) => `ecom-${id}`,
  getEcommercePosContextIdentity: (state) => {
    const licenseKey = state?.licenseDetails?.license_key || 'fixture-license';
    const actorId = state?.currentStaffUser?.id || 'admin';
    return `${licenseKey}:${state?.currentDeviceRole || 'unknown'}:${actorId}`;
  },
  prepareEcommerceOrderPosDraft: store.preparePosDraft
}));

vi.mock('../../services/ecommerce/ecommerceHistoricalReviewProtection', () => ({
  protectHistoricalEcommerceFinancialReview: store.protectHistoricalReview,
  restoreProtectedEcommerceFinancialReview: store.restoreHistoricalReview
}));

vi.mock('../../services/ecommerce/ecommercePosConversionService', () => ({
  inspectEcommercePosOrderFinancialState: store.inspectFinancialState,
  finalizeReconciledEcommerceSale: store.finalizeReconciled,
  reconcileEcommercePosFinancialSaleRemote: store.reconcileFinancialSale
}));

vi.mock('../../services/ecommerce/ecommerceOrderService', () => ({
  releaseEcommerceOrderPosDraft: store.releasePosDraft,
  getEcommerceOrder: store.getRemoteOrder,
  claimEcommerceOrderPosDraft: store.claimRemoteDraft,
  confirmEcommerceOrderPosDraft: store.confirmRemoteDraft
}));

vi.mock('../../services/db/tenantRuntimeRouter', async (importOriginal) => ({
  ...await importOriginal(),
  getTenantRuntimeReadiness: () => store.catalogRuntime
}));

vi.mock('../../services/products/productCatalogQueryService', () => ({
  queryPosCatalogProductById: store.queryCatalogProduct
}));

vi.mock('../../store/usePosCatalogStore', () => ({
  usePosCatalogStore: { getState: () => ({ items: store.posCatalogItems }) }
}));

vi.mock('../../hooks/pos/useActiveOrders', () => ({
  useActiveOrders: { getState: () => store.activeState }
}));

vi.mock('../../services/utils', () => ({
  showMessageModal: store.showMessageModal,
  showConfirmModal: store.showConfirmModal
}));

vi.mock('../../components/ecommerce/orders/EcommerceFulfillmentPanel', () => ({
  default: ({ onTerminalSuccess, financiallyBlocked = false, financialBlockMessage = '' } = {}) => {
    const order = store.state?.selectedEcommerceOrder;
    const fulfillment = order?.fulfillment || {};
    const isCompletionStage = (
      (order?.fulfillmentMethod === 'delivery' && fulfillment.internalStatus === 'out_for_delivery')
      || (order?.fulfillmentMethod !== 'delivery' && fulfillment.internalStatus === 'ready')
    );
    const paymentRegistered = Boolean(fulfillment.paymentRegistered || order?.payment?.status === 'paid');
    return (
      <section data-testid="embedded-fulfillment-panel">
        {financiallyBlocked
          ? <p role="status">{financialBlockMessage}</p>
          : <button type="button">Marcar como listo</button>}
        {isCompletionStage && paymentRegistered && (
          <button type="button" onClick={() => onTerminalSuccess?.('completed', order)}>
            Completar pedido
          </button>
        )}
      </section>
    );
  }
}));

import EcommerceOrdersPage from '../EcommerceOrdersPage';

const orderId = '11111111-1111-4111-8111-111111111111';
const secondOrderId = '22222222-2222-4222-8222-222222222222';
const ecommerceOrdersPageCss = readFileSync('src/pages/EcommerceOrdersPage.css', 'utf8');

const selectedOrder = (id = orderId, status = 'seen') => ({
  id,
  code: id === orderId ? 'EC-00000011' : 'EC-00000012',
  status,
  fulfillmentMethod: 'pickup',
  customer: {
    name: 'Cliente',
    phone: '9610000000',
    address: 'Calle Central 123',
    notes: 'Tocar el timbre azul'
  },
  totals: { subtotal: 20, deliveryFee: 0, discountTotal: 0, taxTotal: 0, total: 20, currency: 'MXN' },
  payment: { method: 'on_delivery', status: 'pending' },
  timestamps: { createdAt: '2026-07-10T12:00:00Z' },
  items: [{ id: 'item', productName: 'Producto', unitPrice: 20, quantity: 1, lineTotal: 20 }],
  events: [],
  contact: { whatsappUrl: 'https://wa.me/529610000000' }
  ,posDraft: { status: 'none', draftId: null, isClaimedByCurrentActor: false, claimToken: null }
});

const baseState = () => ({
  licenseDetails: { features: { ecommerce_order_inbox: true } },
  currentDeviceRole: 'admin',
  currentStaffUser: null,
  ecommerceOrders: [{
    id: orderId,
    code: 'EC-00000011',
    status: 'new',
    customerName: 'Cliente de prueba',
    fulfillmentMethod: 'pickup',
    itemCount: 1,
    total: 20,
    currency: 'MXN',
    createdAt: '2026-07-10T12:00:00Z'
  }, {
    id: secondOrderId,
    code: 'EC-00000012',
    status: 'seen',
    customerName: 'Segundo cliente',
    fulfillmentMethod: 'pickup',
    itemCount: 2,
    total: 40,
    currency: 'MXN',
    createdAt: '2026-07-10T12:05:00Z'
  }],
  ecommerceOrderCounts: { new: 1, seen: 1, pending: 2, accepted: 0, rejected: 0, closed: 0, total: 2 },
  ecommerceOrdersLoading: false,
  ecommerceOrdersRefreshing: false,
  ecommerceOrdersError: null,
  ecommerceOrdersFilter: 'all',
  ecommerceOrdersPagination: { limit: 50, offset: 0, hasMore: false },
  selectedEcommerceOrder: null,
  selectedEcommerceOrderLoading: false,
  selectedEcommerceOrderError: null,
  ecommerceOrderActionLoading: null,
  loadEcommerceOrders: store.loadEcommerceOrders,
  openEcommerceOrder: store.openEcommerceOrder,
  refreshEcommerceOrders: store.refreshEcommerceOrders,
  setEcommerceOrdersFilter: store.setEcommerceOrdersFilter,
  clearSelectedEcommerceOrder: store.clearSelectedEcommerceOrder,
  acceptEcommerceOrder: store.acceptEcommerceOrder,
  rejectEcommerceOrder: store.rejectEcommerceOrder
});

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}

const renderPage = (entry = '/pedidos-online') => render(
  <MemoryRouter initialEntries={[entry]}>
    <Routes>
      <Route path="/pedidos-online" element={<><EcommerceOrdersPage /><LocationProbe /></>} />
    </Routes>
  </MemoryRouter>
);

const renderPreparationFlow = () => render(
  <MemoryRouter initialEntries={['/pedidos-online']}>
    <Routes>
      <Route path="/pedidos-online" element={<><EcommerceOrdersPage /><LocationProbe /></>} />
      <Route path="/" element={<><div data-testid="prepared-pos-route" /><LocationProbe /></>} />
    </Routes>
  </MemoryRouter>
);

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.clearAllMocks();
  store.verifyCash.mockReset().mockResolvedValue({ status: 'open', success: true, context: { fixture: 'cash-context' } });
  store.openCaja.mockReset().mockResolvedValue(true);
  store.cashState = {
    estadoCaja: 'open',
    aperturaPendiente: { montoSugerido: '0' },
    abrirCaja: store.openCaja,
    cashActor: { isStaff: false, responsibleName: 'Admin' },
    isCloudCash: false,
    isCloudCashReadOnly: false,
    isCashAuthorityUnavailable: false
  };
  store.loadEcommerceOrders.mockResolvedValue({ success: true });
  store.openEcommerceOrder.mockResolvedValue({ success: true });
  store.refreshEcommerceOrders.mockResolvedValue({ success: true });
  store.acceptEcommerceOrder.mockResolvedValue({ success: true });
  store.rejectEcommerceOrder.mockResolvedValue({ success: true });
  store.preparePosDraft.mockReset().mockResolvedValue({ success: true, draftId: `ecom-${orderId}` });
  store.releasePosDraft.mockResolvedValue({ success: true });
  store.getRemoteOrder.mockReset();
  store.claimRemoteDraft.mockReset();
  store.confirmRemoteDraft.mockReset();
  store.protectHistoricalReview.mockReset();
  store.restoreHistoricalReview.mockReset();
  store.reconcileFinancialSale.mockReset();
  store.finalizeReconciled.mockReset().mockResolvedValue({ success: true });
  store.protectHistoricalReview.mockResolvedValue({ success: true, generation: 'review-generation-1' });
  store.restoreHistoricalReview.mockResolvedValue({ success: true });
  store.reconcileFinancialSale.mockResolvedValue({
    success: true, orderId, conversionStatus: 'completed',
    convertedSaleId: `ecom-${orderId}`, saleFolio: 'V-000066'
  });
  store.queryCatalogProduct.mockReset();
  store.catalogRuntime = { ready: true, runtime: { opaqueId: 'tenant-a', databaseName: 'db-a', generation: 1 } };
  store.posCatalogItems = [];
  store.showConfirmModal.mockResolvedValue(true);
  store.activeState = { activeOrders: new Map(), releaseEcommerceDraft: vi.fn() };
  store.state = baseState();
});

describe('EcommerceOrdersPage', () => {
  it('renders the loading detail safely while the selected order is temporarily null', () => {
    store.state = {
      ...baseState(),
      selectedEcommerceOrder: null,
      selectedEcommerceOrderLoading: true
    };

    const view = renderPage();

    expect(screen.getByRole('dialog', { name: 'Detalle del pedido online' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByText('Cargando detalle…')).toBeInTheDocument();

    store.state = {
      ...store.state,
      selectedEcommerceOrder: selectedOrder(orderId, 'completed'),
      selectedEcommerceOrderLoading: false
    };
    view.rerender(
      <MemoryRouter initialEntries={['/pedidos-online']}>
        <Routes>
          <Route path="/pedidos-online" element={<><EcommerceOrdersPage /><LocationProbe /></>} />
        </Routes>
      </MemoryRouter>
    );

    expect(screen.getByRole('dialog', { name: 'Detalle del pedido online' }))
      .toHaveTextContent('EC-00000011');
    expect(screen.queryByText('Cargando detalle…')).not.toBeInTheDocument();
  });

  it('renders fulfillment actions inside the opened order detail', () => {
    store.state = { ...baseState(), selectedEcommerceOrder: selectedOrder(orderId, 'accepted') };

    renderPage();

    const detail = screen.getByRole('dialog', { name: 'Detalle del pedido online' });
    expect(detail).toContainElement(screen.getByTestId('embedded-fulfillment-panel'));
    expect(screen.getByRole('button', { name: 'Marcar como listo' })).toBeInTheDocument();
  });

  it('shows structured delivery location and reference while keeping the formatted address', () => {
    const order = selectedOrder(orderId, 'accepted');
    order.fulfillmentMethod = 'delivery';
    order.customer = {
      ...order.customer,
      address: 'Calle Central #24, Centro, Tuxtla, Chiapas, CP 29000',
      deliveryAddress: {
        street: 'Calle Central',
        exteriorNumber: '24',
        interiorNumber: '',
        neighborhood: 'Centro',
        municipality: 'Tuxtla',
        state: 'Chiapas',
        postalCode: '29000',
        reference: 'Frente al parque'
      }
    };
    store.state = { ...baseState(), selectedEcommerceOrder: order };

    renderPage();

    expect(screen.getByText('Calle Central #24, Centro, Tuxtla, Chiapas, CP 29000')).toBeInTheDocument();
    expect(screen.getByText('Municipio / estado / CP')).toBeInTheDocument();
    expect(screen.getByText('Tuxtla · Chiapas · CP 29000')).toBeInTheDocument();
    expect(screen.getByText('Referencia para llegar')).toBeInTheDocument();
    expect(screen.getByText('Frente al parque')).toBeInTheDocument();
  });

  it('keeps secondary mobile detail sections collapsed until requested', () => {
    store.state = { ...baseState(), selectedEcommerceOrder: selectedOrder(orderId, 'accepted') };

    renderPage();

    const customerSection = screen.getByRole('button', { name: /Cliente: Cliente/i });
    const itemsSection = screen.getByRole('button', { name: /Artículos y total: 1 artículo/i });
    expect(customerSection).toHaveAttribute('aria-expanded', 'false');
    expect(itemsSection).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(itemsSection);
    expect(itemsSection).toHaveAttribute('aria-expanded', 'true');
  });

  it('shows prepare only to admin or staff with ecommerce and POS permissions', () => {
    store.state = { ...baseState(), selectedEcommerceOrder: selectedOrder(orderId, 'accepted') };
    const { unmount } = renderPage();
    expect(screen.getByRole('button', { name: /Preparar en Punto de Venta/i })).toBeInTheDocument();
    unmount();

    store.state = {
      ...baseState(),
      currentDeviceRole: 'staff',
      currentStaffUser: { id: 'staff-1', permissions: { ecommerce: true, pos: false } },
      selectedEcommerceOrder: selectedOrder(orderId, 'accepted')
    };
    renderPage();
    expect(screen.queryByRole('button', { name: /Preparar en Punto de Venta/i })).not.toBeInTheDocument();
  });

  it('lets the authorized Cloud operator continue the prepared generation after the first reply was lost', async () => {
    const order = selectedOrder(orderId, 'accepted');
    order.cloudPreparationRequired = true;
    order.posDraft = {
      status: 'prepared', draftId: `ecom-${orderId}`, isClaimedByCurrentActor: false,
      claimToken: null, expiresAt: '2999-01-01T00:00:00.000Z'
    };
    order.posConversion = { status: 'reserved', convertedSaleId: null };
    order.stockReservation = { status: 'reserved', phase: 'fulfillment' };
    order.financialStatus = {
      financialState: 'financial_result_unknown', reviewProtected: false,
      claimState: 'active', reservationState: 'active'
    };
    store.state = { ...baseState(), selectedEcommerceOrder: order };

    renderPreparationFlow();

    fireEvent.click(screen.getByRole('button', { name: 'Continuar preparación' }));
    await waitFor(() => expect(store.preparePosDraft).toHaveBeenCalledWith(
      expect.objectContaining({ order })
    ));
    await screen.findByTestId('prepared-pos-route');
    expect(store.showConfirmModal).not.toHaveBeenCalled();
  });

  it('offers an admin a fenced review action for an accepted order with expired claim and reservation', async () => {
    const order = selectedOrder(orderId, 'accepted');
    order.posDraft = {
      status: 'prepared',
      draftId: `ecom-${orderId}`,
      expiresAt: '2020-01-01T00:00:00.000Z',
      isClaimedByCurrentActor: false,
      claimToken: null
    };
    order.stockReservation = { status: 'expired', phase: 'fulfillment' };
    order.posConversion = { status: 'idle' };
    store.state = { ...baseState(), selectedEcommerceOrder: order };

    renderPreparationFlow();

    fireEvent.click(await screen.findByRole('button', { name: 'Proteger revisión y continuar vendiendo' }));
    await waitFor(() => expect(store.protectHistoricalReview).toHaveBeenCalledWith({
      orderId: `ecom-${orderId}`,
      remoteOrder: order
    }));
    expect(store.showConfirmModal).toHaveBeenCalledWith(
      expect.stringContaining('sin reactivar el claim'),
      expect.objectContaining({
        title: 'Proteger revisión histórica',
        confirmButtonText: 'Proteger y continuar'
      })
    );
    await screen.findByTestId('prepared-pos-route');
    expect(screen.getByTestId('location')).toHaveTextContent('/');
    expect(store.showMessageModal).toHaveBeenCalledWith(
      expect.stringContaining('resultado financiero desconocido'), null, { type: 'success' }
    );
  });

  it('does not offer historical protection while a prepared claim is still live', () => {
    const order = selectedOrder(orderId, 'accepted');
    order.posDraft = {
      status: 'prepared',
      draftId: `ecom-${orderId}`,
      expiresAt: '2999-01-01T00:00:00.000Z',
      isClaimedByCurrentActor: false,
      claimToken: null
    };
    order.stockReservation = { status: 'expired', phase: 'fulfillment' };
    store.state = { ...baseState(), selectedEcommerceOrder: order };

    renderPage();

    expect(screen.queryByRole('button', { name: 'Proteger revisión y continuar vendiendo' })).not.toBeInTheDocument();
  });

  it('keeps a durable protected review in the inbox and hides incompatible actions', () => {
    const order = selectedOrder(orderId, 'accepted');
    order.posDraft = {
      status: 'prepared', draftId: `ecom-${orderId}`,
      expiresAt: '2020-01-01T00:00:00.000Z', isClaimedByCurrentActor: false
    };
    order.stockReservation = { status: 'expired', phase: 'fulfillment' };
    order.financialStatus = {
      claimState: 'expired', reservationState: 'expired', financialState: 'review_protected',
      reviewProtected: true, reviewGeneration: 'review-generation-1',
      review: {
        orderId, ecommerceOrderId: orderId, generation: 'review-generation-1',
        state: 'review_protected', financialMode: 'unknown', dispatchAuthorized: false,
        terminalResolutionAuthorized: false
      }
    };
    const listRow = {
      ...baseState().ecommerceOrders[0],
      status: 'accepted', stockReservationStatus: 'expired',
      financialStatus: order.financialStatus
    };
    store.state = {
      ...baseState(), ecommerceOrders: [listRow], selectedEcommerceOrder: order
    };

    renderPage();

    expect(screen.getByRole('dialog')).toHaveTextContent('Revisión financiera protegida');
    expect(screen.getByText(/no revalidar mientras se revisa la venta/i)).toBeInTheDocument();
    expect(screen.getByText('Claim POS')).toBeInTheDocument();
    expect(screen.getByText('Vencido')).toBeInTheDocument();
    expect(screen.getByText('Vencida')).toBeInTheDocument();
    expect(screen.getAllByText('Reserva de inventario')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Restaurar revisión en esta terminal' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Revalidar stock y reservar nuevamente' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Proteger revisión y continuar vendiendo' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Liberar borrador' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Marcar como listo' })).not.toBeInTheDocument();
  });

  it('shows a paid FIN01 sale separately from pending commercial payment and offers only authorized reconciliation', async () => {
    const order = selectedOrder(orderId, 'accepted');
    order.posDraft = {
      status: 'prepared', draftId: `ecom-${orderId}`,
      expiresAt: '2020-01-01T00:00:00.000Z', isClaimedByCurrentActor: false
    };
    order.posConversion = { status: 'reserved', convertedSaleId: null };
    order.stockReservation = { status: 'expired', phase: 'fulfillment' };
    order.financialStatus = {
      claimState: 'expired', reservationState: 'expired',
      financialState: 'sale_confirmed_pending_reconciliation',
      reconciliationAuthorized: true, operationState: 'completed', operationResolved: true,
      saleId: `ecom-${orderId}`, saleFolio: 'V-000066', salePaymentStatus: 'paid', saleTotal: 25,
      evidenceAt: '2026-12-11T12:00:00.000Z'
    };
    const listRow = {
      ...baseState().ecommerceOrders[0], status: 'accepted', stockReservationStatus: 'expired',
      financialStatus: order.financialStatus
    };
    store.state = {
      ...baseState(), ecommerceOrders: [listRow], selectedEcommerceOrder: order
    };

    renderPage();

    expect(screen.getByRole('dialog')).toHaveTextContent('Venta confirmada · conciliar · V-000066');
    expect(screen.getByText('Pago comercial del pedido').parentElement).toHaveTextContent('Pendiente al entregar');
    expect(screen.getByText('Pago de la venta POS').parentElement).toHaveTextContent('Pagado');
    expect(screen.getByText('Folio financiero original').parentElement).toHaveTextContent('V-000066');
    expect(screen.getByText(/no vuelvas a cobrar ni revalides/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Revalidar stock y reservar nuevamente' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Proteger revisión y continuar vendiendo' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Liberar borrador' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Marcar como listo' })).not.toBeInTheDocument();

    store.finalizeReconciled.mockResolvedValueOnce({ success: false, code: 'ECOMMERCE_LOCAL_FINALIZATION_PENDING' });
    fireEvent.click(screen.getByRole('button', { name: 'Conciliar venta existente' }));
    await waitFor(() => expect(store.reconcileFinancialSale).toHaveBeenCalledWith({
      orderId, licenseDetails: store.state.licenseDetails
    }));
    await waitFor(() => expect(store.finalizeReconciled).toHaveBeenCalledWith(expect.objectContaining({
      orderId, convertedSaleId: `ecom-${orderId}`, saleFolio: 'V-000066'
    })));
    await waitFor(() => expect(store.showMessageModal).toHaveBeenCalledWith(
      expect.stringContaining('Falta verificar el cierre'), null, { type: 'warning' }
    ));
    expect(store.showConfirmModal).toHaveBeenCalledWith(
      expect.stringContaining('no crea una venta, cobra, mueve inventario ni cambia el folio'),
      expect.objectContaining({ confirmButtonText: 'Conciliar sin volver a cobrar' })
    );
  });

  it('presents an expired reservation as historical after conversion while preserving fulfillment', () => {
    const order = selectedOrder(orderId, 'converted_to_sale');
    order.stockReservation = { status: 'expired', phase: 'fulfillment' };
    order.posConversion = { status: 'completed', convertedSaleId: 'sale-original' };
    order.financialStatus = { financialState: 'converted_sale', saleFolio: 'V-000066',
      salePaymentStatus: 'paid', saleTotal: 25 };
    store.state = { ...baseState(), selectedEcommerceOrder: order,
      ecommerceOrders: [{ ...baseState().ecommerceOrders[0], status: order.status,
        stockReservationStatus: 'expired', financialStatus: order.financialStatus }] };
    renderPage();
    expect(screen.getAllByText('Reserva histórica vencida · venta conciliada')).toHaveLength(2);
    expect(screen.queryByText(/requiere revalidación/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/stock debe verificarse nuevamente/i)).not.toBeInTheDocument();
    expect(screen.getByText('Pago comercial del pedido').parentElement).toHaveTextContent('Pendiente al entregar');
    expect(screen.getByText('Pago de la venta POS').parentElement).toHaveTextContent('Pagado');
    expect(screen.getByRole('button', { name: 'Marcar como listo' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Revalidar stock/ })).not.toBeInTheDocument();
  });

  it('does not carry paid sale evidence or an asynchronous query into another protected order', async () => {
    const paid = selectedOrder(orderId, 'converted_to_sale');
    paid.financialStatus = { financialState: 'converted_sale', saleFolio: 'V-000066',
      salePaymentStatus: 'paid', saleTotal: 25, operationState: 'completed' };
    paid.posConversion = { status: 'completed' };
    let resolveQuery;
    store.inspectFinancialState.mockReturnValue(new Promise((resolve) => { resolveQuery = resolve; }));
    store.state = { ...baseState(), selectedEcommerceOrder: paid,
      selectedEcommerceOrderLicenseIdentity: 'license-a', selectedEcommerceOrderActorIdentity: 'actor-a' };
    const view = renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Consultar intento local' }));
    const protectedOrder = selectedOrder(secondOrderId, 'accepted');
    protectedOrder.totals = { ...protectedOrder.totals, total: 40 };
    protectedOrder.financialStatus = { financialState: 'review_protected', reviewProtected: true,
      reviewGeneration: 'other-generation', review: { state: 'review_protected' } };
    store.state = { ...store.state, selectedEcommerceOrder: protectedOrder };
    view.rerender(<MemoryRouter initialEntries={['/pedidos-online']}><Routes>
      <Route path="/pedidos-online" element={<><EcommerceOrdersPage /><LocationProbe /></>} />
    </Routes></MemoryRouter>);
    resolveQuery({ outcome: 'receipt_confirmed', message: 'V-000066' });
    await waitFor(() => expect(store.inspectFinancialState).toHaveBeenCalled());
    expect(screen.getByRole('dialog')).toHaveTextContent('Revisión financiera protegida');
    expect(screen.getByRole('dialog')).not.toHaveTextContent('V-000066');
    expect(screen.queryByText('Pago de la venta POS')).not.toBeInTheDocument();
    expect(screen.queryByText('Total FIN01')).not.toBeInTheDocument();
    expect(screen.queryByText('completed')).not.toBeInTheDocument();
  });

  it('labels an earlier local financial query stale when the financial reference changes', async () => {
    const order = selectedOrder(orderId, 'accepted');
    order.posDraft = { status: 'prepared', draftId: `ecom-${orderId}` };
    order.posConversion = { status: 'reserved' };
    order.financialStatus = {
      financialState: 'financial_result_unknown',
      operationState: 'processing',
      saleId: 'original-financial-reference',
      reviewGeneration: 'review-generation-1'
    };
    store.state = {
      ...baseState(), selectedEcommerceOrder: order,
      selectedEcommerceOrderLicenseIdentity: 'license-a',
      selectedEcommerceOrderActorIdentity: 'actor-a'
    };
    store.inspectFinancialState.mockResolvedValue({ outcome: 'indeterminate', message: 'indeterminate' });

    const view = renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Consultar intento local' }));
    const queryStatus = () => screen.getAllByRole('status').find((element) => (
      element.textContent.includes('No se pudo confirmar el resultado en esta consulta')
    ));
    await waitFor(() => expect(queryStatus()).toBeTruthy());
    expect(queryStatus()).toHaveTextContent('No se pudo confirmar el resultado en esta consulta');
    expect(screen.queryByText('indeterminate')).not.toBeInTheDocument();

    store.state = {
      ...store.state,
      selectedEcommerceOrder: {
        ...order,
        financialStatus: { ...order.financialStatus, saleId: 'new-financial-reference' }
      }
    };
    view.rerender(
      <MemoryRouter initialEntries={['/pedidos-online']}>
        <Routes>
          <Route path="/pedidos-online" element={<><EcommerceOrdersPage /><LocationProbe /></>} />
        </Routes>
      </MemoryRouter>
    );
    expect(queryStatus()).toHaveTextContent('Consulta anterior; la referencia financiera cambió.');
    expect(queryStatus()).toHaveTextContent('No se pudo confirmar el resultado en esta consulta');
  });

  it('keeps the order detail compact at the 905 by 428 operator viewport', () => {
    window.innerWidth = 905;
    window.innerHeight = 428;
    vi.stubGlobal('matchMedia', vi.fn((query) => ({
      matches: query === '(min-width: 960px)' ? false : false,
      addEventListener: vi.fn(), removeEventListener: vi.fn()
    })));
    store.state = { ...baseState(), selectedEcommerceOrder: selectedOrder(orderId, 'accepted') };

    renderPage();

    expect(screen.getByRole('button', { name: /Cliente: Cliente/i })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('button', { name: /Artículos y total: 1 artículo/i })).toHaveAttribute('aria-expanded', 'false');
    expect(window.matchMedia).toHaveBeenCalledWith('(min-width: 960px)');
  });

  it('prepares an accepted order from the real store action using the canonical product ID when POS has no catalog page loaded', async () => {
    const order = selectedOrder(orderId, 'accepted');
    order.items = [{
      id: 'order-item-1',
      sourceProductId: 'catalog-product-42',
      productName: 'Producto en el pedido',
      unitPrice: 28,
      quantity: 1,
      lineTotal: 28,
      options: { tamaño: 'chico' }
    }];
    store.state = {
      ...baseState(),
      licenseDetails: { license_key: 'LICENSE-STORE-1', features: { ecommerce_order_inbox: true } },
      selectedEcommerceOrder: order
    };
    const remoteOrder = {
      ...order,
      posDraft: { status: 'none', draftId: null, isClaimedByCurrentActor: false, claimToken: null },
      items: order.items
    };
    store.getRemoteOrder.mockResolvedValue({ success: true, order: remoteOrder });
    store.claimRemoteDraft.mockResolvedValue({
      success: true,
      order: {
        ...remoteOrder,
        posDraft: { status: 'claimed', isClaimedByCurrentActor: true, claimToken: 'claim-42' }
      }
    });
    store.confirmRemoteDraft.mockResolvedValue({
      success: true,
      order: {
        ...remoteOrder,
        posDraft: {
          status: 'prepared',
          draftId: `ecom-${orderId}`,
          isClaimedByCurrentActor: true,
          claimToken: 'claim-42'
        },
        fulfillment: { internalStatus: 'preparing' }
      }
    });
    store.queryCatalogProduct.mockResolvedValue({
      id: 'catalog-product-42',
      name: 'Producto canónico',
      price: 35,
      isActive: true,
      batchManagement: { enabled: false }
    });
    const activeOrders = new Map();
    store.activeState = {
      activeOrders,
      currentOrderId: null,
      upsertEcommerceDraft: vi.fn((draft) => {
        activeOrders.set(draft.id, draft);
        store.activeState.currentOrderId = draft.id;
        return { success: true, created: true };
      }),
      updateOrder: vi.fn((draftId, patch) => {
        const current = activeOrders.get(draftId);
        if (current) activeOrders.set(draftId, { ...current, ...patch });
      }),
      updateOrderItems: vi.fn((draftId, items) => {
        const current = activeOrders.get(draftId);
        if (current) activeOrders.set(draftId, { ...current, items });
      }),
      updateEcommerceDraftStatus: vi.fn((draftId, status) => {
        const current = activeOrders.get(draftId);
        if (current) activeOrders.set(draftId, { ...current, ecommerceDraftStatus: status });
      }),
      removeEcommerceDraftLocal: vi.fn((draftId) => activeOrders.delete(draftId)),
      switchOrder: vi.fn((draftId) => {
        store.activeState.currentOrderId = draftId;
      }),
      releaseEcommerceDraft: vi.fn()
    };
    const { prepareEcommerceOrderPosDraft } = await vi.importActual('../../services/ecommerce/ecommercePosDraftService');
    store.preparePosDraft.mockImplementationOnce(prepareEcommerceOrderPosDraft);

    renderPreparationFlow();
    fireEvent.click(screen.getByRole('button', { name: /Preparar en Punto de Venta/i }));

    await screen.findByTestId('prepared-pos-route');
    expect(screen.getByTestId('location')).toHaveTextContent('/');
    expect(store.queryCatalogProduct).toHaveBeenCalledTimes(1);
    expect(store.queryCatalogProduct).toHaveBeenCalledWith('catalog-product-42');
    expect(store.posCatalogItems).toEqual([]);
    expect(store.claimRemoteDraft).toHaveBeenCalledWith(expect.objectContaining({ orderId }));
    expect(store.confirmRemoteDraft).toHaveBeenCalledWith(expect.objectContaining({
      orderId,
      draftId: `ecom-${orderId}`,
      claimToken: 'claim-42'
    }));
    expect(store.releasePosDraft).not.toHaveBeenCalled();
    expect(activeOrders.get(`ecom-${orderId}`)).toMatchObject({
      origin: 'ecommerce',
      ecommerceDraftStatus: 'prepared',
      ecommerceClaimToken: 'claim-42',
      items: [{
        id: 'catalog-product-42',
        price: 28,
        currentPosPrice: 35,
        ecommerceSnapshotPrice: 28,
        ecommerceOrderItemId: 'order-item-1',
        ecommerceOptions: { tamaño: 'chico' }
      }]
    });
    expect(store.activeState.currentOrderId).toBe(`ecom-${orderId}`);
  });

  it('keeps preparation available, shows the confirmed-closed hint and returns focus after Ahora no', async () => {
    store.state = { ...baseState(), selectedEcommerceOrder: selectedOrder(orderId, 'accepted') };
    store.cashState = { ...store.cashState, estadoCaja: 'needs_opening' };
    store.preparePosDraft.mockResolvedValueOnce({
      success: false,
      code: 'ECOMMERCE_POS_CASH_REQUIRED',
      cashContext: { fixture: 'cash-context' },
      message: 'Abre Caja para pasar pedidos en línea al Punto de Venta.'
    });

    renderPreparationFlow();

    expect(screen.getByText('Abre Caja para pasar pedidos en línea al Punto de Venta')).toBeInTheDocument();
    const prepareButton = screen.getByRole('button', { name: 'Preparar en Punto de Venta' });
    expect(prepareButton).toBeEnabled();
    fireEvent.click(prepareButton);

    const dialog = await screen.findByRole('dialog', { name: 'Abre Caja para continuar' });
    expect(dialog).toHaveTextContent('Necesitas una Caja abierta en esta terminal para pasar este pedido al Punto de Venta. El pedido seguirá en la bandeja si decides no abrirla ahora');
    expect(within(dialog).getByRole('button', { name: 'Abrir Caja' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Ahora no' })).toHaveFocus();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Ahora no' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Abre Caja para continuar' })).not.toBeInTheDocument());
    await waitFor(() => expect(prepareButton).toHaveFocus());
    expect(store.preparePosDraft).toHaveBeenCalledTimes(1);
    expect(store.openCaja).not.toHaveBeenCalled();
  });

  it('treats Escape as Ahora no and does not retry the same folio', async () => {
    store.state = { ...baseState(), selectedEcommerceOrder: selectedOrder(orderId, 'accepted') };
    store.preparePosDraft.mockResolvedValueOnce({
      success: false,
      code: 'ECOMMERCE_POS_CASH_REQUIRED',
      cashContext: { fixture: 'cash-context' }
    });

    renderPreparationFlow();
    const prepareButton = screen.getByRole('button', { name: 'Preparar en Punto de Venta' });
    fireEvent.click(prepareButton);
    const dialog = await screen.findByRole('dialog', { name: 'Abre Caja para continuar' });
    fireEvent.keyDown(dialog, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Abre Caja para continuar' })).not.toBeInTheDocument());
    await waitFor(() => expect(prepareButton).toHaveFocus());
    expect(store.preparePosDraft).toHaveBeenCalledTimes(1);
  });

  it('does not offer the opening modal when Caja permission is missing or verification fails', async () => {
    store.state = {
      ...baseState(),
      currentDeviceRole: 'staff',
      currentStaffUser: { id: 'staff-1', permissions: { ecommerce: true, pos: true, cash_register: false } },
      selectedEcommerceOrder: selectedOrder(orderId, 'accepted')
    };
    store.cashState = { ...store.cashState, estadoCaja: 'needs_opening' };
    store.preparePosDraft.mockResolvedValueOnce({
      success: false,
      code: 'CASH_PERMISSION_REQUIRED',
      message: 'No tienes permiso para abrir Caja.'
    });

    const { unmount } = renderPreparationFlow();
    expect(screen.queryByText('Abre Caja para pasar pedidos en línea al Punto de Venta')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Preparar en Punto de Venta' }));
    await waitFor(() => expect(store.showMessageModal).toHaveBeenCalledWith(
      'No tienes permiso para abrir Caja.', null, { type: 'warning' }
    ));
    expect(screen.queryByRole('dialog', { name: 'Abre Caja para continuar' })).not.toBeInTheDocument();
    unmount();

    store.state = { ...baseState(), selectedEcommerceOrder: selectedOrder(orderId, 'accepted') };
    store.preparePosDraft.mockResolvedValueOnce({
      success: false,
      code: 'CASH_STATE_UNKNOWN',
      message: 'No pudimos verificar tu Caja. Intenta de nuevo.'
    });
    renderPreparationFlow();
    fireEvent.click(screen.getByRole('button', { name: 'Preparar en Punto de Venta' }));
    await waitFor(() => expect(store.showMessageModal).toHaveBeenCalledWith(
      'No pudimos verificar tu Caja. Intenta de nuevo.', null, { type: 'warning' }
    ));
    expect(screen.queryByRole('dialog', { name: 'Abre Caja para continuar' })).not.toBeInTheDocument();
  });

  it.each([
    ['Free Local', false],
    ['Pro Cloud', true]
  ])('%s opens Caja through the existing callback, revalidates and prepares the same order once', async (_plan, isCloudCash) => {
    const order = selectedOrder(orderId, 'accepted');
    store.state = { ...baseState(), selectedEcommerceOrder: order };
    store.cashState = {
      ...store.cashState,
      estadoCaja: 'needs_opening',
      isCloudCash,
      cashActor: { isStaff: true, responsibleName: 'Operadora QA' }
    };
    const cashContext = { fixture: 'business-1:operator-1:station-1' };
    store.preparePosDraft
      .mockResolvedValueOnce({ success: false, code: 'ECOMMERCE_POS_CASH_REQUIRED', cashContext })
      .mockResolvedValueOnce({ success: true, draftId: `ecom-${orderId}` });
    store.verifyCash
      .mockResolvedValueOnce({ status: 'closed', context: cashContext })
      .mockResolvedValueOnce({ status: 'closed', context: cashContext })
      .mockResolvedValueOnce({ status: 'open', context: cashContext });

    renderPreparationFlow();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preparar en Punto de Venta' })); });
    const prompt = screen.getByRole('dialog', { name: 'Abre Caja para continuar' });
    await act(async () => { fireEvent.click(within(prompt).getByRole('button', { name: 'Abrir Caja' })); });
    const openingDialog = screen.getByRole('dialog', { name: 'Apertura de Caja' });
    expect(within(openingDialog).getByPlaceholderText('Nombre del operador')).toHaveValue('Operadora QA');
    const countedCash = within(openingDialog).getByRole('spinbutton', { name: /^Efectivo contado/ });
    const submit = within(openingDialog).getByRole('button', { name: 'Abrir Caja y continuar' });
    if (isCloudCash) expect(submit).toBeDisabled();
    await act(async () => { fireEvent.change(countedCash, { target: { value: '0' } }); });
    expect(countedCash).toHaveValue(0);
    expect(submit).toBeEnabled();
    await act(async () => { fireEvent.click(submit); });

    await screen.findByTestId('prepared-pos-route');
    expect(store.openCaja).toHaveBeenCalledTimes(1);
    expect(store.preparePosDraft).toHaveBeenCalledTimes(2);
    expect(store.preparePosDraft.mock.calls[1][0]).toMatchObject({ order, expectedCashContext: cashContext });
    expect(store.verifyCash).toHaveBeenCalledTimes(3);
    expect(store.showMessageModal).toHaveBeenCalledWith(expect.stringContaining('Pedido EC-00000011 preparado'), null, { type: 'success' });
  });

  it('keeps the online order when preparation throws after Caja was opened and shows the cause', async () => {
    const order = selectedOrder(orderId, 'accepted');
    store.state = { ...baseState(), selectedEcommerceOrder: order };
    store.cashState = {
      ...store.cashState,
      estadoCaja: 'needs_opening',
      isCloudCash: true,
      cashActor: { isStaff: true, responsibleName: 'Operadora QA' }
    };
    const cashContext = { fixture: 'business-1:operator-1:station-1' };
    store.preparePosDraft
      .mockResolvedValueOnce({ success: false, code: 'ECOMMERCE_POS_CASH_REQUIRED', cashContext })
      .mockRejectedValueOnce(new Error('Falló la lectura del catálogo'));
    store.verifyCash
      .mockResolvedValueOnce({ status: 'closed', context: cashContext })
      .mockResolvedValueOnce({ status: 'closed', context: cashContext })
      .mockResolvedValueOnce({ status: 'open', context: cashContext });

    renderPreparationFlow();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preparar en Punto de Venta' })); });
    const prompt = screen.getByRole('dialog', { name: 'Abre Caja para continuar' });
    await act(async () => { fireEvent.click(within(prompt).getByRole('button', { name: 'Abrir Caja' })); });
    const openingDialog = screen.getByRole('dialog', { name: 'Apertura de Caja' });
    const openingAmounts = within(openingDialog).getAllByRole('spinbutton');
    fireEvent.change(openingAmounts[1], { target: { value: '0' } });
    await act(async () => { fireEvent.click(within(openingDialog).getByRole('button', { name: 'Abrir Caja y continuar' })); });

    expect(store.showMessageModal).toHaveBeenCalledWith(
      'Falló la lectura del catálogo', null, { type: 'warning' }
    );
    expect(store.openCaja).toHaveBeenCalledTimes(1);
    expect(store.preparePosDraft).toHaveBeenCalledTimes(2);
    expect(store.state.selectedEcommerceOrder.id).toBe(orderId);
    expect(screen.queryByTestId('prepared-pos-route')).not.toBeInTheDocument();
  });

  it('stops if selection changes while the Caja prompt is open', async () => {
    store.state = { ...baseState(), selectedEcommerceOrder: selectedOrder(orderId, 'accepted') };
    const view = renderPreparationFlow();
    const firstOrder = selectedOrder(orderId, 'accepted');
    store.state = { ...baseState(), selectedEcommerceOrder: firstOrder };
    view.rerender(
      <MemoryRouter initialEntries={['/pedidos-online']}>
        <Routes><Route path="/pedidos-online" element={<><EcommerceOrdersPage /><LocationProbe /></>} /><Route path="/" element={<><div data-testid="prepared-pos-route" /><LocationProbe /></>} /></Routes>
      </MemoryRouter>
    );
    store.preparePosDraft.mockResolvedValueOnce({
      success: false,
      code: 'ECOMMERCE_POS_CASH_REQUIRED',
      cashContext: { fixture: 'cash-context' }
    });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preparar en Punto de Venta' })); });
    screen.getByRole('dialog', { name: 'Abre Caja para continuar' });

    store.state = { ...store.state, selectedEcommerceOrder: selectedOrder(secondOrderId, 'accepted') };
    view.rerender(
      <MemoryRouter initialEntries={['/pedidos-online']}>
        <Routes><Route path="/pedidos-online" element={<><EcommerceOrdersPage /><LocationProbe /></>} /><Route path="/" element={<><div data-testid="prepared-pos-route" /><LocationProbe /></>} /></Routes>
      </MemoryRouter>
    );

    expect(screen.queryByRole('dialog', { name: 'Abre Caja para continuar' })).not.toBeInTheDocument();
    expect(store.preparePosDraft).toHaveBeenCalledTimes(1);
    expect(store.openCaja).not.toHaveBeenCalled();
    expect(store.showMessageModal).toHaveBeenCalledWith(expect.stringContaining('Cambió el pedido'), null, { type: 'warning' });
  });

  it('stops before opening Caja when the selected order changes during the pre-open verification', async () => {
    let resolveVerification;
    store.state = { ...baseState(), selectedEcommerceOrder: selectedOrder(orderId, 'accepted') };
    store.preparePosDraft.mockResolvedValueOnce({
      success: false,
      code: 'ECOMMERCE_POS_CASH_REQUIRED',
      cashContext: { fixture: 'cash-context' }
    });
    store.verifyCash.mockReturnValueOnce(new Promise((resolve) => { resolveVerification = resolve; }));
    const view = renderPreparationFlow();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preparar en Punto de Venta' })); });
    const prompt = screen.getByRole('dialog', { name: 'Abre Caja para continuar' });
    await act(async () => { fireEvent.click(within(prompt).getByRole('button', { name: 'Abrir Caja' })); });
    expect(store.verifyCash).toHaveBeenCalledTimes(1);

    store.state = { ...baseState(), selectedEcommerceOrder: selectedOrder(secondOrderId, 'accepted') };
    view.rerender(
      <MemoryRouter initialEntries={['/pedidos-online']}>
        <Routes><Route path="/pedidos-online" element={<><EcommerceOrdersPage /><LocationProbe /></>} /><Route path="/" element={<><div data-testid="prepared-pos-route" /><LocationProbe /></>} /></Routes>
      </MemoryRouter>
    );
    await act(async () => { resolveVerification({ status: 'closed', context: { fixture: 'cash-context' } }); });

    expect(store.openCaja).not.toHaveBeenCalled();
    expect(store.preparePosDraft).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: 'Apertura de Caja' })).not.toBeInTheDocument();
  });

  it.each([
    ['Free Local', false],
    ['Pro Cloud', true]
  ])('%s stops after Caja opens when the selected folio changes during the post-open verification', async (_plan, isCloudCash) => {
    let resolvePostOpenVerification;
    const order = selectedOrder(orderId, 'accepted');
    const cashContext = { fixture: 'business-1:operator-1:station-1' };
    store.state = { ...baseState(), selectedEcommerceOrder: order };
    store.cashState = {
      ...store.cashState,
      estadoCaja: 'needs_opening',
      isCloudCash,
      cashActor: { isStaff: true, responsibleName: 'Operadora QA' }
    };
    store.preparePosDraft.mockResolvedValueOnce({
      success: false, code: 'ECOMMERCE_POS_CASH_REQUIRED', cashContext
    });
    store.verifyCash
      .mockResolvedValueOnce({ status: 'closed', context: cashContext })
      .mockResolvedValueOnce({ status: 'closed', context: cashContext })
      .mockReturnValueOnce(new Promise((resolve) => { resolvePostOpenVerification = resolve; }));
    const view = renderPreparationFlow();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preparar en Punto de Venta' })); });
    const prompt = screen.getByRole('dialog', { name: 'Abre Caja para continuar' });
    await act(async () => { fireEvent.click(within(prompt).getByRole('button', { name: 'Abrir Caja' })); });
    const openingDialog = screen.getByRole('dialog', { name: 'Apertura de Caja' });
    const openingAmounts = within(openingDialog).getAllByRole('spinbutton');
    fireEvent.change(openingAmounts[1], { target: { value: '0' } });
    await act(async () => { fireEvent.click(within(openingDialog).getByRole('button', { name: 'Abrir Caja y continuar' })); });
    expect(store.verifyCash).toHaveBeenCalledTimes(3);

    store.state = { ...baseState(), selectedEcommerceOrder: selectedOrder(secondOrderId, 'accepted') };
    view.rerender(
      <MemoryRouter initialEntries={['/pedidos-online']}>
        <Routes><Route path="/pedidos-online" element={<><EcommerceOrdersPage /><LocationProbe /></>} /><Route path="/" element={<><div data-testid="prepared-pos-route" /><LocationProbe /></>} /></Routes>
      </MemoryRouter>
    );
    await act(async () => { resolvePostOpenVerification({ status: 'open', context: cashContext }); });

    expect(screen.queryByRole('dialog', { name: 'Apertura de Caja' })).not.toBeInTheDocument();
    expect(store.openCaja).toHaveBeenCalledTimes(1);
    expect(store.preparePosDraft).toHaveBeenCalledTimes(1);
    expect(store.state.selectedEcommerceOrder.id).toBe(secondOrderId);
    expect(store.claimRemoteDraft).not.toHaveBeenCalled();
    expect(store.confirmRemoteDraft).not.toHaveBeenCalled();
    expect(screen.queryByTestId('prepared-pos-route')).not.toBeInTheDocument();
  });

  it('shows a safe conflict state when another device owns the claim', () => {
    const order = selectedOrder(orderId, 'accepted');
    order.posDraft = { status: 'claimed', isClaimedByCurrentActor: false };
    store.state = { ...baseState(), selectedEcommerceOrder: order };
    renderPage();

    expect(screen.getByRole('button', { name: 'En preparación en otro dispositivo' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Preparar en Punto de Venta/i })).not.toBeInTheDocument();
  });

  it('deduplicates prepare clicks while the action is pending', async () => {
    let resolvePrepare;
    store.preparePosDraft.mockReturnValue(new Promise((resolve) => { resolvePrepare = resolve; }));
    store.state = { ...baseState(), selectedEcommerceOrder: selectedOrder(orderId, 'accepted') };
    renderPage();

    const button = screen.getByRole('button', { name: /Preparar en Punto de Venta/i });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(store.preparePosDraft).toHaveBeenCalledTimes(1);

    resolvePrepare({ success: false, code: 'FIXTURE', message: 'fixture' });
    await waitFor(() => expect(store.showMessageModal).toHaveBeenCalled());
  });
  it('loads the inbox and keeps address and notes out of the list', async () => {
    renderPage();

    await waitFor(() => expect(store.loadEcommerceOrders).toHaveBeenCalledWith({
      filter: 'all',
      force: false
    }));

    expect(screen.getByText('EC-00000011')).toBeInTheDocument();
    expect(screen.getByText('Cliente de prueba')).toBeInTheDocument();
    expect(screen.queryByText('Calle Central 123')).not.toBeInTheDocument();
    expect(screen.queryByText('Tocar el timbre azul')).not.toBeInTheDocument();
  });

  it.each([
    ['folio selection', 'selection'],
    ['leaving the screen', 'unmount']
  ])('invalidates the network continuation after %s changes', async (_label, invalidation) => {
    let resolvePreparation;
    let isRequestCurrent;
    store.state = { ...baseState(), selectedEcommerceOrder: selectedOrder(orderId, 'accepted') };
    store.preparePosDraft.mockImplementationOnce((request) => {
      isRequestCurrent = request.isRequestCurrent;
      return new Promise((resolve) => { resolvePreparation = resolve; });
    });
    const view = renderPreparationFlow();

    fireEvent.click(screen.getByRole('button', { name: 'Preparar en Punto de Venta' }));
    await waitFor(() => expect(typeof isRequestCurrent).toBe('function'));
    expect(isRequestCurrent()).toBe(true);

    if (invalidation === 'selection') {
      store.state = { ...baseState(), selectedEcommerceOrder: selectedOrder(secondOrderId, 'accepted') };
      view.rerender(
        <MemoryRouter initialEntries={['/pedidos-online']}>
          <Routes><Route path="/pedidos-online" element={<><EcommerceOrdersPage /><LocationProbe /></>} /></Routes>
        </MemoryRouter>
      );
    } else {
      view.unmount();
    }

    expect(isRequestCurrent()).toBe(false);
    resolvePreparation({ success: true, draftId: `ecom-${orderId}` });
    await Promise.resolve();
    await Promise.resolve();
    expect(store.claimRemoteDraft).not.toHaveBeenCalled();
    expect(store.confirmRemoteDraft).not.toHaveBeenCalled();
  });

  it('does not call the inbox RPC while the device role is unresolved', async () => {
    store.state = {
      ...baseState(),
      currentDeviceRole: null
    };

    renderPage();
    await Promise.resolve();

    expect(store.loadEcommerceOrders).not.toHaveBeenCalled();
    expect(store.openEcommerceOrder).not.toHaveBeenCalled();
  });

  it('opens a valid deep link through the shared detail intent and removes the query immediately', async () => {
    renderPage(`/pedidos-online?order=${orderId}`);

    await waitFor(() => expect(store.openEcommerceOrder).toHaveBeenCalledWith(orderId, {
      force: true,
      markSeen: true
    }));
    expect(screen.getByTestId('location')).toHaveTextContent('/pedidos-online');
    expect(screen.getByTestId('location')).not.toHaveTextContent('?order=');
  });

  it('creates a new detail intent for every card click', () => {
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: /Abrir EC-00000011/i }));
    fireEvent.click(screen.getByRole('button', { name: /Abrir EC-00000012/i }));

    expect(store.openEcommerceOrder).toHaveBeenNthCalledWith(1, orderId, { markSeen: true });
    expect(store.openEcommerceOrder).toHaveBeenNthCalledWith(2, secondOrderId, { markSeen: true });
  });

  it('clears the current detail and stale deep link when the filter changes', async () => {
    store.state = {
      ...baseState(),
      selectedEcommerceOrder: selectedOrder()
    };
    renderPage(`/pedidos-online?order=${orderId}`);
    await waitFor(() => expect(store.openEcommerceOrder).toHaveBeenCalled());

    fireEvent.change(screen.getByRole('combobox', { name: 'Estado' }), {
      target: { value: 'pending' }
    });

    await waitFor(() => expect(store.clearSelectedEcommerceOrder).toHaveBeenCalled());
    expect(store.setEcommerceOrdersFilter).toHaveBeenCalledWith('pending');
    expect(store.loadEcommerceOrders).toHaveBeenCalledWith({
      filter: 'pending',
      limit: 50,
      offset: 0,
      force: true
    });
    expect(screen.getByTestId('location')).not.toHaveTextContent('?order=');
  });

  it('groups orders by operational stage and searches without exposing more customer data', () => {
    renderPage();

    expect(screen.getByRole('heading', { name: 'Pedidos en línea' })).toBeInTheDocument();
    expect(screen.getByText('La búsqueda aplica a la página actual.')).toBeInTheDocument();
    expect(screen.queryByText('Tienda online')).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Requieren atención' }))
      .toContainElement(screen.getByText('EC-00000011'));
    expect(screen.getByRole('region', { name: 'En proceso' }))
      .toContainElement(screen.getByText('EC-00000012'));

    fireEvent.change(screen.getByRole('searchbox', { name: 'Buscar pedidos' }), {
      target: { value: 'Segundo cliente' }
    });

    expect(screen.queryByText('EC-00000011')).not.toBeInTheDocument();
    expect(screen.getByText('EC-00000012')).toBeInTheDocument();
  });

  it('lets mobile users jump between operational groups without traversing every list', () => {
    renderPage();

    const attentionTab = screen.getByRole('tab', { name: 'Atención, 1 pedido' });
    const processTab = screen.getByRole('tab', { name: 'En proceso, 1 pedido' });
    expect(attentionTab).toHaveAttribute('aria-selected', 'true');

    fireEvent.click(processTab);

    expect(processTab).toHaveAttribute('aria-selected', 'true');
    expect(attentionTab).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('region', { name: 'En proceso' })).toHaveClass('is-mobile-active');
  });

  it('selects attention when pending results replace a previously selected closed group', () => {
    const view = renderPage();
    fireEvent.click(screen.getByRole('tab', { name: 'Cerrados, 0 pedidos' }));

    store.state = {
      ...baseState(),
      ecommerceOrdersFilter: 'pending',
      ecommerceOrders: [{ ...baseState().ecommerceOrders[0], status: 'new' }]
    };
    view.rerender(
      <MemoryRouter initialEntries={['/pedidos-online']}>
        <Routes><Route path="/pedidos-online" element={<><EcommerceOrdersPage /><LocationProbe /></>} /></Routes>
      </MemoryRouter>
    );

    expect(screen.getByRole('tab', { name: 'Atención, 1 pedido' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('region', { name: 'Requieren atención' })).toHaveClass('is-mobile-active');
  });

  it('selects the first populated group when all results replace a previous empty group', () => {
    const view = renderPage();
    fireEvent.click(screen.getByRole('tab', { name: 'Cerrados, 0 pedidos' }));

    store.state = {
      ...baseState(),
      ecommerceOrdersFilter: 'all',
      ecommerceOrders: [{ ...baseState().ecommerceOrders[1], status: 'seen' }]
    };
    view.rerender(
      <MemoryRouter initialEntries={['/pedidos-online']}>
        <Routes><Route path="/pedidos-online" element={<><EcommerceOrdersPage /><LocationProbe /></>} /></Routes>
      </MemoryRouter>
    );

    expect(screen.getByRole('tab', { name: 'En proceso, 1 pedido' })).toHaveAttribute('aria-selected', 'true');
  });

  it('selects process when pending results contain only seen orders', () => {
    store.state = {
      ...baseState(),
      ecommerceOrdersFilter: 'pending',
      ecommerceOrders: [{ ...baseState().ecommerceOrders[1], status: 'seen' }]
    };
    renderPage();

    expect(screen.getByRole('tab', { name: 'En proceso, 1 pedido' })).toHaveAttribute('aria-selected', 'true');
  });

  it('keeps converted-to-sale orders in process while fulfillment is active', () => {
    store.state = {
      ...baseState(),
      ecommerceOrdersFilter: 'accepted',
      ecommerceOrders: [{
        ...baseState().ecommerceOrders[0],
        status: 'converted_to_sale',
        fulfillmentStatus: 'out_for_delivery'
      }]
    };
    renderPage();

    expect(screen.getByRole('tab', { name: 'En proceso, 1 pedido' })).toHaveAttribute('aria-selected', 'true');
  });

  it('groups terminal fulfillment and rejected orders under Cerrados', () => {
    const orders = [
      { ...baseState().ecommerceOrders[0], id: 'completed-order', code: 'EC-COMPLETE', status: 'accepted', fulfillmentStatus: 'completed' },
      { ...baseState().ecommerceOrders[1], id: 'cancelled-order', code: 'EC-CANCELLED', status: 'accepted', fulfillmentStatus: 'cancelled' },
      { ...baseState().ecommerceOrders[0], id: 'rejected-order', code: 'EC-REJECTED', status: 'rejected' }
    ];
    store.state = {
      ...baseState(),
      ecommerceOrders: orders,
      ecommerceOrderCounts: { ...baseState().ecommerceOrderCounts, closed: 3, total: 3 }
    };

    renderPage();

    const closed = screen.getByRole('region', { name: 'Cerrados' });
    expect(closed).toContainElement(screen.getByText('EC-COMPLETE'));
    expect(closed).toContainElement(screen.getByText('EC-CANCELLED'));
    expect(closed).toContainElement(screen.getByText('EC-REJECTED'));
  });

  it('uses the closed backend scope when the history filter is selected', async () => {
    renderPage();

    fireEvent.change(screen.getByRole('combobox', { name: 'Estado' }), {
      target: { value: 'closed' }
    });

    await waitFor(() => expect(store.loadEcommerceOrders).toHaveBeenCalledWith({
      filter: 'closed',
      limit: 50,
      offset: 0,
      force: true
    }));
  });

  it('navigates bounded pages and replaces the visible rows without mixing results', () => {
    const firstPageOrder = baseState().ecommerceOrders[0];
    const secondPageOrder = baseState().ecommerceOrders[1];
    store.state = {
      ...baseState(),
      ecommerceOrders: [firstPageOrder],
      ecommerceOrdersPagination: { limit: 1, offset: 0, hasMore: true }
    };
    const view = renderPage();

    expect(screen.getByText('Página 1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Página anterior' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Página siguiente' })).not.toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Página siguiente' }));
    expect(store.loadEcommerceOrders).toHaveBeenCalledWith({
      filter: 'all',
      limit: 1,
      offset: 1,
      force: true
    });

    store.state = {
      ...store.state,
      ecommerceOrders: [secondPageOrder],
      ecommerceOrdersPagination: { limit: 1, offset: 1, hasMore: false }
    };
    view.rerender(
      <MemoryRouter initialEntries={['/pedidos-online']}>
        <Routes><Route path="/pedidos-online" element={<><EcommerceOrdersPage /><LocationProbe /></>} /></Routes>
      </MemoryRouter>
    );

    expect(screen.getByText('Página 2')).toBeInTheDocument();
    expect(screen.queryByText('EC-00000011')).not.toBeInTheDocument();
    expect(screen.getByText('EC-00000012')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Página anterior' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Página siguiente' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Página anterior' }));
    expect(store.loadEcommerceOrders).toHaveBeenCalledWith({
      filter: 'all',
      limit: 1,
      offset: 0,
      force: true
    });
  });

  it('renders one compact pagination after the order results with accessible icon controls', () => {
    renderPage();

    const board = screen.getByRole('region', { name: 'Resultados de pedidos' });
    const pagination = screen.getByRole('navigation', { name: 'Paginación de pedidos' });
    const previous = within(pagination).getByRole('button', { name: 'Página anterior' });
    const next = within(pagination).getByRole('button', { name: 'Página siguiente' });

    expect(screen.getAllByRole('navigation', { name: 'Paginación de pedidos' })).toHaveLength(1);
    expect(board.compareDocumentPosition(pagination) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(previous).toHaveAttribute('title', 'Página anterior');
    expect(next).toHaveAttribute('title', 'Página siguiente');
    expect(previous).toBeDisabled();
    expect(next).toBeDisabled();
  });

  it('resets the pagination offset when the filter changes', async () => {
    store.state = {
      ...baseState(),
      ecommerceOrdersPagination: { limit: 25, offset: 50, hasMore: true }
    };
    renderPage();

    fireEvent.change(screen.getByRole('combobox', { name: 'Estado' }), {
      target: { value: 'closed' }
    });

    await waitFor(() => expect(store.loadEcommerceOrders).toHaveBeenCalledWith({
      filter: 'closed',
      limit: 25,
      offset: 0,
      force: true
    }));
  });

  it('keeps search page-local while the pagination scope remains explicit', () => {
    store.state = {
      ...baseState(),
      ecommerceOrders: [baseState().ecommerceOrders[0]],
      ecommerceOrdersPagination: { limit: 1, offset: 0, hasMore: true }
    };
    renderPage();

    expect(screen.getByText('La búsqueda aplica a la página actual.')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Buscar pedidos' }), {
      target: { value: 'EC-00000012' }
    });

    expect(screen.getByText('No encontramos pedidos')).toBeInTheDocument();
  });

  it('labels the new online POS preparation action as Preparar en Punto de Venta', () => {
    const order = selectedOrder(orderId, 'accepted');
    order.fulfillmentMethod = 'delivery';
    order.fulfillment = {
      internalStatus: 'out_for_delivery',
      status: 'out_for_delivery',
      paymentRegistered: false,
      version: 4
    };
    store.state = { ...baseState(), selectedEcommerceOrder: order };

    renderPage();

    expect(screen.getByRole('button', { name: 'Preparar en Punto de Venta' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Completar pedido' })).not.toBeInTheDocument();
  });

  it('exposes completion in the detail once payment is registered', () => {
    const order = selectedOrder(orderId, 'accepted');
    order.fulfillmentMethod = 'delivery';
    order.fulfillment = {
      internalStatus: 'out_for_delivery',
      status: 'out_for_delivery',
      paymentRegistered: true,
      version: 4
    };
    store.state = { ...baseState(), selectedEcommerceOrder: order };

    renderPage();

    expect(screen.getByRole('button', { name: 'Completar pedido' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cobrar en Punto de Venta' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Completar pedido' }));
    expect(store.showMessageModal).toHaveBeenCalledWith('Pedido completado', null, { type: 'success' });
  });

  it('shows paid and POS conversion evidence in the terminal detail', () => {
    const order = selectedOrder(orderId, 'converted_to_sale');
    order.fulfillmentMethod = 'delivery';
    order.payment = { method: 'cash', status: 'pending' };
    order.fulfillment = {
      internalStatus: 'out_for_delivery',
      status: 'out_for_delivery',
      paymentRegistered: true,
      version: 4
    };
    order.posConversion = {
      status: 'completed',
      convertedSaleId: 'sale-125'
    };
    store.state = { ...baseState(), selectedEcommerceOrder: order };

    renderPage();

    expect(screen.getByText('Registrado en Punto de Venta')).toBeInTheDocument();
    expect(screen.getByText('Registrada · sale-125')).toBeInTheDocument();
  });

  it('keeps accepted and active converted sales in process', () => {
    store.state = {
      ...baseState(),
      ecommerceOrdersFilter: 'accepted',
      ecommerceOrders: [
        { ...baseState().ecommerceOrders[0], status: 'accepted' },
        { ...baseState().ecommerceOrders[1], status: 'converted_to_sale' }
      ]
    };
    renderPage();

    expect(screen.getByRole('tab', { name: 'En proceso, 2 pedidos' })).toHaveAttribute('aria-selected', 'true');
  });

  it('keeps the active mobile group when it still has visible orders', () => {
    renderPage();
    const processTab = screen.getByRole('tab', { name: 'En proceso, 1 pedido' });
    fireEvent.click(processTab);

    fireEvent.change(screen.getByRole('searchbox', { name: 'Buscar pedidos' }), {
      target: { value: 'Segundo cliente' }
    });

    expect(processTab).toHaveAttribute('aria-selected', 'true');
  });

  it('keeps a stable valid group for an empty result set', () => {
    renderPage();
    const closedTab = screen.getByRole('tab', { name: 'Cerrados, 0 pedidos' });
    fireEvent.click(closedTab);

    fireEvent.change(screen.getByRole('searchbox', { name: 'Buscar pedidos' }), {
      target: { value: 'sin coincidencias' }
    });

    expect(closedTab).toHaveAttribute('aria-selected', 'true');
  });

  it('moves to the group containing the first local search match', () => {
    renderPage();

    fireEvent.change(screen.getByRole('searchbox', { name: 'Buscar pedidos' }), {
      target: { value: 'Segundo cliente' }
    });

    expect(screen.getByRole('tab', { name: 'En proceso, 1 pedido' })).toHaveAttribute('aria-selected', 'true');
  });

  it('keeps the three-column detail grid out of tablet widths', () => {
    expect(ecommerceOrdersPageCss).toContain('@media (min-width: 960px)');
    expect(ecommerceOrdersPageCss).not.toContain('@media (min-width: 760px)');
  });

  it('collapses long mobile groups into six-order batches', () => {
    const seedOrder = baseState().ecommerceOrders[0];
    store.state = {
      ...baseState(),
      ecommerceOrders: Array.from({ length: 8 }, (_, index) => ({
        ...seedOrder,
        id: `mobile-order-${index + 1}`,
        code: `EC-MOBILE-${index + 1}`
      }))
    };
    renderPage();

    const moreButton = screen.getByRole('button', { name: 'Mostrar 2 más · 2 restantes' });
    expect(moreButton).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(moreButton);
    expect(screen.getByRole('button', { name: 'Mostrar menos' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('region', { name: 'Requieren atención' })).toHaveClass('is-mobile-expanded');
  });

  it('closes the detail through clearSelectedEcommerceOrder', () => {
    store.state = {
      ...baseState(),
      selectedEcommerceOrder: selectedOrder()
    };
    renderPage();

    fireEvent.click(screen.getAllByRole('button', { name: 'Cerrar detalle' })[1]);
    expect(store.clearSelectedEcommerceOrder).toHaveBeenCalledTimes(1);
  });

  it('uses the currently visible order id for accept and reject actions', async () => {
    store.state = {
      ...baseState(),
      selectedEcommerceOrder: selectedOrder(secondOrderId, 'seen')
    };
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Aceptar pedido' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar aceptación' }));
    await waitFor(() => expect(store.acceptEcommerceOrder).toHaveBeenCalledWith(secondOrderId));

    fireEvent.click(screen.getByRole('button', { name: 'Rechazar pedido' }));
    fireEvent.change(screen.getByRole('textbox', { name: /Motivo/i }), {
      target: { value: 'Sin existencia' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar rechazo' }));
    await waitFor(() => expect(store.rejectEcommerceOrder).toHaveBeenCalledWith(secondOrderId, 'Sin existencia'));
  });

  it('does not expose actions while the selected detail is changing', () => {
    store.state = {
      ...baseState(),
      selectedEcommerceOrder: selectedOrder(orderId, 'seen'),
      selectedEcommerceOrderLoading: true
    };
    renderPage();

    expect(screen.getByRole('dialog', { name: 'Detalle del pedido online' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByRole('button', { name: 'Aceptar pedido' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rechazar pedido' })).not.toBeInTheDocument();
  });

  it('disables both actions while an operation is active', () => {
    store.state = {
      ...baseState(),
      selectedEcommerceOrder: selectedOrder(orderId, 'seen'),
      ecommerceOrderActionLoading: 'accept'
    };
    renderPage();

    expect(screen.getByRole('button', { name: /Aceptando/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Rechazar pedido' })).toBeDisabled();
  });

  it('shows authorized PII in detail without exposing future operational actions', () => {
    store.state = {
      ...baseState(),
      selectedEcommerceOrder: selectedOrder(orderId, 'accepted')
    };

    renderPage();

    expect(screen.getByText('9610000000')).toBeInTheDocument();
    expect(screen.getByText('Calle Central 123')).toBeInTheDocument();
    expect(screen.getByText('Tocar el timbre azul')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Abrir WhatsApp/i }))
      .toHaveAttribute('href', 'https://wa.me/529610000000');
    expect(screen.queryByRole('button', { name: /Preparando/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Convertir a venta/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Aceptar pedido/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Rechazar pedido/i })).not.toBeInTheDocument();
  });
});
