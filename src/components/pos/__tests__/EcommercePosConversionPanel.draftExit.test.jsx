// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  activeState: null,
  appState: null,
  recover: vi.fn(),
  verifyRemote: vi.fn(),
  inspect: vi.fn(),
  protectReview: vi.fn(),
  retryConfirmation: vi.fn(),
  showConfirmModal: vi.fn(),
  showMessageModal: vi.fn()
}));

vi.mock('../../../hooks/pos/ecommerceCheckoutInitiationSingleFlight', () => ({
  getEcommerceCheckoutInitiation: () => null
}));

vi.mock('../../../hooks/pos/useActiveOrders', () => ({
  useActiveOrders: Object.assign(
    (selector) => selector(mocks.activeState),
    { getState: () => mocks.activeState }
  )
}));

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: (selector) => selector(mocks.appState)
}));

vi.mock('../../../services/ecommerce/ecommercePosCheckoutConversion', () => ({
  ECOMMERCE_CONVERSION_STATUS: {
    IDLE: 'idle',
    VALIDATING: 'validating',
    PAYMENT_PENDING: 'payment_pending',
    PROCESSING_SALE: 'processing_sale',
    SALE_CREATED: 'sale_created',
    CONFIRMATION_PENDING: 'confirmation_pending',
    COMPLETED: 'completed',
    ERROR: 'error'
  },
  ECOMMERCE_POS_CONVERSION_CONTRACT_VERSION: 2
}));

vi.mock('../../../services/ecommerce/ecommercePosConversionService', () => ({
  ECOMMERCE_REMOTE_CONTRACT_PENDING: 'ECOMMERCE_REMOTE_CONVERSION_CONTRACT_PENDING',
  getEcommerceActorIdentity: () => 'admin:device-a',
  getEcommerceClaimIdentity: () => 'claim-test',
  getEcommercePosConversionRemoteState: mocks.verifyRemote,
  inspectEcommercePosOrderFinancialState: mocks.inspect,
  recoverEcommercePosConversion: mocks.recover,
  retryEcommerceConversionConfirmation: mocks.retryConfirmation,
  updateEcommerceConversionState: vi.fn()
}));

vi.mock('../../../services/ecommerce/ecommercePosDraftService', () => ({
  getEcommercePosContextIdentity: () => 'ecomctx-test'
}));

vi.mock('../../../services/ecommerce/ecommerceHistoricalReviewProtection', () => ({
  protectHistoricalEcommerceFinancialReview: mocks.protectReview
}));

vi.mock('../../../services/utils', () => ({
  showConfirmModal: mocks.showConfirmModal,
  showMessageModal: mocks.showMessageModal
}));

import EcommercePosConversionPanel from '../EcommercePosConversionPanel';

const createOrder = (overrides = {}) => ({
  id: 'ecom-order-local',
  origin: 'ecommerce',
  ecommerceOrderId: 'order-local',
  ecommerceLicenseIdentity: 'ecomctx-test',
  ecommerceDraftStatus: 'prepared',
  ecommerceInventoryStatus: 'pending',
  ecommerceRemoteContractVersion: 2,
  ecommerceRemoteStateVerifiedAt: '2026-07-31T23:57:08.000Z',
  ecommerceRemoteDraftStatus: 'prepared',
  ecommerceRemoteClaimOwned: true,
  ecommerceRemoteClaimValid: true,
  ecommerceRemoteConversionStatus: 'idle',
  ecommerceRemoteConversionOwned: false,
  ecommerceConversionStatus: 'idle',
  ecommerceOperationalStatus: 'ready',
  ...overrides
});

const setActiveOrder = (order) => {
  mocks.activeState = {
    activeOrders: new Map([[order.id, order]]),
    updateOrder: vi.fn(),
    switchOrder: vi.fn(),
    releaseEcommerceDraft: vi.fn().mockResolvedValue({ success: true }),
    removeEcommerceDraftLocal: vi.fn().mockReturnValue({ success: true })
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.appState = { licenseDetails: { license_key: 'test-license' } };
  mocks.recover.mockResolvedValue({ success: true });
  mocks.inspect.mockResolvedValue({ classification: 'indeterminate', message: 'El pedido permanece protegido.' });
  mocks.protectReview.mockResolvedValue({ success: true, generation: 'review-generation-1' });
  mocks.verifyRemote.mockResolvedValue({
    success: true,
    contractVersion: 2,
    draftStatus: 'prepared',
    claimOwned: true,
    claimValid: true,
    conversionStatus: 'idle'
  });
  mocks.showConfirmModal.mockResolvedValue(true);
});

afterEach(() => cleanup());

const renderInRouter = (element) => render(
  <MemoryRouter initialEntries={['/']}>
    <Routes><Route path="*" element={element} /></Routes>
  </MemoryRouter>
);

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}</output>;
}

describe('EcommercePosConversionPanel draft exit actions', () => {
  it('releases an owned ecommerce draft from the POS panel', async () => {
    const order = createOrder();
    setActiveOrder(order);
    const onDraftRemoved = vi.fn();

    renderInRouter(
      <EcommercePosConversionPanel
        order={order}
        onCheckout={vi.fn()}
        onDraftRemoved={onDraftRemoved}
      />
    );

    await waitFor(() => expect(screen.getByRole('button', { name: 'Liberar del Punto de Venta' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Liberar del Punto de Venta' }));

    await waitFor(() => {
      expect(mocks.activeState.releaseEcommerceDraft).toHaveBeenCalledWith(
        order.id,
        'released_from_pos_panel'
      );
    });
    expect(onDraftRemoved).toHaveBeenCalledTimes(1);
    expect(mocks.showMessageModal).toHaveBeenCalledWith(
      'Pedido liberado del Punto de Venta. Continúa aceptado en la bandeja.',
      null,
      { type: 'success' }
    );
  });

  it('keeps a released but financially unresolved order available for protection', async () => {
    const order = createOrder({
      ecommerceRemoteDraftStatus: 'released',
      ecommerceRemoteClaimOwned: false,
      ecommerceRemoteClaimValid: false
    });
    setActiveOrder(order);
    const onDraftRemoved = vi.fn();

    renderInRouter(
      <EcommercePosConversionPanel
        order={order}
        onCheckout={vi.fn()}
        onDraftRemoved={onDraftRemoved}
      />
    );

    expect(screen.queryByRole('button', { name: 'Cobrar pedido' })).not.toBeInTheDocument();
    expect(screen.getByText('Reserva ecommerce liberada')).toBeInTheDocument();

    expect(screen.queryByRole('button', { name: 'Retirar de este dispositivo' })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Dejar pendiente y continuar vendiendo' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Dejar pendiente y continuar vendiendo' }));

    await waitFor(() => {
      expect(mocks.protectReview).toHaveBeenCalledWith({ orderId: order.id });
    });
    expect(mocks.activeState.releaseEcommerceDraft).not.toHaveBeenCalled();
    expect(mocks.activeState.removeEcommerceDraftLocal).not.toHaveBeenCalled();
    expect(onDraftRemoved).not.toHaveBeenCalled();
  });

  it('distinguishes an expired claim from a release and offers safe historical protection', async () => {
    const order = createOrder({
      ecommerceRemoteDraftStatus: 'prepared',
      ecommerceRemoteClaimOwned: false,
      ecommerceRemoteClaimValid: false,
      ecommerceRemoteClaimExpiresAt: '2026-12-01T00:00:00.000Z',
      ecommerceClaimToken: 'expired-claim'
    });
    setActiveOrder(order);

    renderInRouter(<EcommercePosConversionPanel order={order} onCheckout={vi.fn()} />);

    expect(screen.getByText('Reserva ecommerce vencida')).toBeInTheDocument();
    expect(screen.getByText(/vencimiento no demuestra que el cobro haya tenido rollback/i)).toBeInTheDocument();
    expect(screen.queryByText('Liberado en otro dispositivo')).not.toBeInTheDocument();

    await waitFor(() => expect(screen.getByRole('button', { name: 'Dejar pendiente y continuar vendiendo' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Dejar pendiente y continuar vendiendo' }));
    await waitFor(() => expect(mocks.protectReview).toHaveBeenCalledWith({ orderId: order.id }));
    expect(mocks.showMessageModal).toHaveBeenCalledWith(
      expect.stringContaining('Revisión protegida con resultado financiero desconocido'),
      null,
      { type: 'success' }
    );
  });

  it('uses an explicit read-only inspection flow for an already protected history', async () => {
    const order = createOrder({
      ecommerceLicenseIdentity: 'ecomctx-test',
      ecommerceClaimToken: 'historic-claim',
      ecommerceFinancialReviewGeneration: 'review-generation-1',
      ecommerceFinancialReviewState: 'review_protected',
      ecommerceFinancialReview: {
        version: 1,
        kind: 'historical_protection',
        orderId: 'ecom-order-local',
        ecommerceOrderId: 'order-local',
        licenseIdentity: 'ecomctx-test',
        generation: 'review-generation-1',
        state: 'review_protected',
        financialMode: 'unknown',
        terminalResolution: null,
        protectedAt: '2026-12-09T12:00:00.000Z',
        protectedByActorKey: 'admin:device-a',
        protectedByDeviceRef: 'device-a'
      }
    });
    setActiveOrder(order);
    mocks.inspect.mockResolvedValue({
      classification: 'receipt_confirmed',
      message: 'FIN01 confirmó el recibo del intento original.'
    });

    renderInRouter(<EcommercePosConversionPanel order={order} onCheckout={vi.fn()} />);

    expect(screen.getByText(/Resultado financiero desconocido/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cobrar pedido' })).not.toBeInTheDocument();
    expect(mocks.recover).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Consultar estado financiero' }));

    await waitFor(() => expect(mocks.inspect).toHaveBeenCalledWith({
      order: {
        id: order.ecommerceOrderId,
        posDraft: { draftId: order.id, claimToken: order.ecommerceClaimToken }
      },
      licenseDetails: mocks.appState.licenseDetails
    }));
    expect(screen.getByText(/receipt_confirmed:/)).toBeInTheDocument();
    expect(screen.getByText(/la revisión no se resolvió ni se modificó/i)).toBeInTheDocument();
  });

  it('returns to the selected commercial cart through the canonical POS route', async () => {
    const protectedOrder = createOrder({
      ecommerceFinancialReviewGeneration: 'review-generation-1',
      ecommerceFinancialReviewState: 'review_protected',
      ecommerceFinancialReview: {
        version: 1,
        kind: 'historical_protection',
        orderId: 'ecom-order-local',
        ecommerceOrderId: 'order-local',
        licenseIdentity: 'ecomctx-test',
        state: 'review_protected',
        financialMode: 'unknown',
        generation: 'review-generation-1',
        terminalResolution: null,
        protectedAt: '2026-12-11T12:00:00.000Z',
        protectedByActorKey: 'admin:device-a',
        protectedByDeviceRef: 'device-a'
      }
    });
    const commercialOrder = { id: 'commercial-cart-1', status: 'open', items: [] };
    const switchOrder = vi.fn((orderId) => { mocks.activeState.currentOrderId = orderId; });
    mocks.activeState = {
      activeOrders: new Map([[protectedOrder.id, protectedOrder], [commercialOrder.id, commercialOrder]]),
      switchOrder,
      updateOrder: vi.fn(),
      releaseEcommerceDraft: vi.fn(),
      removeEcommerceDraftLocal: vi.fn()
    };

    render(
      <MemoryRouter initialEntries={['/ecommerce-draft']}>
        <Routes>
          <Route path="/ecommerce-draft" element={<>
            <EcommercePosConversionPanel order={protectedOrder} onCheckout={vi.fn()} />
            <LocationProbe />
          </>} />
          <Route path="/" element={<>
            <output data-testid="commercial-pos-cart">{mocks.activeState.currentOrderId}</output>
            <LocationProbe />
          </>} />
          <Route path="*" element={<div data-testid="not-found-route">404</div>} />
        </Routes>
      </MemoryRouter>
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Continuar en carrito comercial' }));

    expect(switchOrder).toHaveBeenCalledWith(commercialOrder.id);
    expect(mocks.activeState.currentOrderId).toBe(commercialOrder.id);
    expect(screen.getByTestId('location')).toHaveTextContent('/');
    expect(screen.queryByTestId('not-found-route')).not.toBeInTheDocument();
  });
});
