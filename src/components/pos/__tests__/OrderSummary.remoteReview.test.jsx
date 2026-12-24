// @vitest-environment jsdom
import "fake-indexeddb/auto";
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  state: null, actor: null, capture: vi.fn(), assertCurrent: vi.fn(), confirm: vi.fn(), message: vi.fn(),
  refunds: vi.fn(), table: vi.fn(), releaseStock: vi.fn(), cloudWrite: vi.fn()
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('../../../hooks/useFeatureConfig', () => ({ useFeatureConfig: () => ({ hasLayaway: false }) }));
vi.mock('../../../hooks/pos/useActiveOrders', () => ({
  useActiveOrders: Object.assign((selector) => selector(mocks.state), { getState: () => mocks.state })
}));
vi.mock('../../../services/auth/actorRuntimeController', () => ({ actorRuntimeController: { capture: mocks.capture, assertCurrent: mocks.assertCurrent } }));
vi.mock('../../../services/auth/useActorRuntimeSnapshot', () => ({ useActorRuntimeSnapshot: () => mocks.actor }));
vi.mock('../../../services/auth/refundsActorAuthorization', () => ({ captureRefundsActorHandle: mocks.refunds }));
vi.mock('../../../hooks/pos/posActorAuthorityUi', () => ({ handlePosActorAuthorityError: () => true }));
vi.mock('../../../services/db/dexie', () => ({ db: { table: mocks.table }, STORES: { SALES: 'sales', FINANCIAL_INTENTS: 'financial_intents' } }));
vi.mock('../../../services/sales/inventoryFlow', () => ({ releaseCommittedStock: mocks.releaseStock }));
vi.mock('../../../services/restaurant/restaurantOrdersRepository', () => ({ restaurantOrdersRepository: { upsertRestaurantOrder: mocks.cloudWrite, cancelRestaurantOrder: mocks.cloudWrite } }));
vi.mock('../../../hooks/restaurant/useRestaurantOrderCloudStatus', () => ({
  useRestaurantOrderCloudStatus: () => ({ items: [], hasCancelledItems: false }),
  buildRestaurantCloudStatusSummary: vi.fn(), RESTAURANT_CLOUD_STATUS_EVENT: 'restaurant-status'
}));
vi.mock('../../../services/restaurant/restaurantOrderReconciliation', () => ({
  getRestaurantCloudItemLocalLineId: () => null,
  isCartItemCancelledByKitchen: () => false
}));
vi.mock('../../../services/restaurant/restaurantOrderAccountAdjustment', () => ({
  applyKitchenCancelledItemsAdjustment: () => ({ success: true, changed: false }),
  persistKitchenCancelledItemsAdjustment: vi.fn()
}));
vi.mock('../../../services/utils', () => ({ showConfirmModal: mocks.confirm, showMessageModal: mocks.message }));
vi.mock('../OrderDiscountPanel', () => ({ default: () => null }));
vi.mock('../EcommercePosDraftBanner', () => ({ default: () => null }));
import OrderSummary from '../OrderSummary';

const props = { showRestaurantActions: true, canSplitOrder: true, onOpenPayment: vi.fn(), onOpenSplit: vi.fn() };
const presentationContext = {
  actorKey: 'actor-a', actorGeneration: 3, actorSessionId: 'session-1', deviceRef: 'device-a',
  tenantId: 'tenant-1', tenantDatabase: 'db-a', tenantGeneration: 7
};
const presentationActor = {
  actorKey: 'actor-a', generation: 3, deviceRef: 'device-a',
  tenant: { opaqueId: 'tenant-1', databaseName: 'db-a', generation: 7 }
};
const click = async () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cerrar revisión' })); });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.actor = { status: 'granted', actorType: 'staff', actorId: 'staff-1', sessionId: 'session-1', permissions: [] };
  mocks.capture.mockReturnValue({ tenant: { opaqueId: 'tenant-1' }, assertCurrent: vi.fn() });
  mocks.refunds.mockReturnValue({ assertCurrent: vi.fn() });
  mocks.confirm.mockResolvedValue(true);
  const shadow = {
    id: 'QA-REMOTE-1', localOrderId: 'QA-REMOTE-1', isSaved: true,
    restaurantCloudHydrated: true, reservationAuthority: 'cloud',
    tenantOpaqueId: 'tenant-1', restaurantCloudTenantId: 'tenant-1',
    items: [{ id: 'pizza', name: 'Pizza', price: 50, quantity: 1 }]
  };
  mocks.state = {
    currentOrderId: shadow.id, activeOrders: new Map([[shadow.id, shadow]]),
    getTotalPrice: () => 50, updateItemQuantity: vi.fn(), removeItem: vi.fn(), setTableData: vi.fn(),
    removeOrder: vi.fn().mockResolvedValue({ success: true }), cancelCurrentOrder: vi.fn(), releaseEcommerceDraft: vi.fn(),
    cancelOrder: vi.fn().mockResolvedValue({ success: true }), discardTableEditSession: vi.fn().mockResolvedValue({ success: true })
  };
});
afterEach(cleanup);

describe('remote table review closure', () => {
  it('keeps an ordinary open commercial cart in the normal checkout state', () => {
    const order = {
      id: 'commercial-cart-1', isSaved: false,
      items: [{ id: 'product-1', name: 'Producto', price: 20, quantity: 1 }]
    };
    mocks.state = {
      ...mocks.state, currentOrderId: order.id,
      activeOrders: new Map([[order.id, order]])
    };

    render(<OrderSummary {...props} />);

    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByText('Pedido protegido')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cobrar' })).toBeEnabled();
  });

  it('allows checkout without exposing actions that mutate a read-only cloud review', () => {
    render(<OrderSummary {...props} />);
    expect(screen.getByText(/Vista sincronizada de solo lectura/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cobrar' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Cerrar revisión' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Actualizar Mesa' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Dividir Cuenta' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Agregar una unidad de/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Quitar una unidad de/ })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Mesa o identificador')).toBeDisabled();
  });

  it('closes locally without refunds, cancellation, financial, inventory or database writes', async () => {
    render(<OrderSummary {...props} />);
    expect(screen.queryByRole('button', { name: 'Salir sin guardar' })).not.toBeInTheDocument();
    await click();
    expect(mocks.confirm).toHaveBeenCalledWith(
      'La mesa se quitará de este dispositivo, pero seguirá abierta y disponible en Mesas.',
      { title: 'Cerrar revisión', confirmButtonText: 'Cerrar revisión', cancelButtonText: 'Seguir revisando' }
    );
    expect(mocks.state.removeOrder).toHaveBeenCalledExactlyOnceWith('QA-REMOTE-1');
    expect(mocks.capture).toHaveBeenCalledExactlyOnceWith();
    for (const forbidden of [mocks.refunds, mocks.table, mocks.releaseStock, mocks.cloudWrite, mocks.state.cancelCurrentOrder]) {
      expect(forbidden).not.toHaveBeenCalled();
    }
  });
  it('keeps the shadow when confirmation is declined', async () => {
    mocks.confirm.mockResolvedValue(false);
    render(<OrderSummary {...props} />);
    await click();
    expect(mocks.state.removeOrder).not.toHaveBeenCalled();
  });
  it('closes the mobile summary after removing the current shadow', async () => {
    const onClose = vi.fn();
    render(<OrderSummary {...props} isMobileModal onClose={onClose} />);
    await click();
    expect(onClose).toHaveBeenCalledOnce();
    expect(mocks.state.removeOrder.mock.invocationCallOrder[0]).toBeLessThan(onClose.mock.invocationCallOrder[0]);
  });
  it('removes only the captured shadow after switching tabs and leaves the new mobile view open', async () => {
    let resolve;
    mocks.confirm.mockImplementation(() => new Promise((done) => { resolve = done; }));
    const onClose = vi.fn();
    render(<OrderSummary {...props} isMobileModal onClose={onClose} />);
    await click();
    mocks.state.currentOrderId = 'local-order';
    mocks.state.activeOrders.set('local-order', { id: 'local-order', items: [] });
    await act(async () => resolve(true));
    expect(mocks.state.removeOrder).toHaveBeenCalledExactlyOnceWith('QA-REMOTE-1');
    expect(onClose).not.toHaveBeenCalled();
  });
  it.each(['actor', 'replacement', 'missing'])('ignores a stale confirmation after %s changes', async (change) => {
    let resolve;
    mocks.confirm.mockImplementation(() => new Promise((done) => { resolve = done; }));
    render(<OrderSummary {...props} />);
    await click();
    if (change === 'actor') mocks.capture.mock.results[0].value.assertCurrent.mockImplementation(() => { throw new Error('stale'); });
    if (change === 'replacement') mocks.state.activeOrders.set('QA-REMOTE-1', { ...mocks.state.activeOrders.get('QA-REMOTE-1') });
    if (change === 'missing') mocks.state.activeOrders.delete('QA-REMOTE-1');
    await act(async () => resolve(true));
    expect(mocks.state.removeOrder).not.toHaveBeenCalled();
  });
  it('coalesces double click into one confirmation and one removal', async () => {
    let resolve;
    mocks.confirm.mockImplementation(() => new Promise((done) => { resolve = done; }));
    render(<OrderSummary {...props} />);
    await act(async () => {
      const button = screen.getByRole('button', { name: 'Cerrar revisión' });
      fireEvent.click(button);
      fireEvent.click(button);
    });
    await act(async () => resolve(true));
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(mocks.state.removeOrder).toHaveBeenCalledOnce();
  });
  it.each(['hydrated', 'authority', 'terminal', 'empty'])('recognizes the %s shadow contract, including terminal/empty reviews', async (kind) => {
    const shadow = mocks.state.activeOrders.get('QA-REMOTE-1');
    if (kind === 'hydrated') delete shadow.reservationAuthority;
    if (kind === 'authority') delete shadow.restaurantCloudHydrated;
    if (kind === 'terminal') shadow.restaurantCloudTerminalState = 'terminal';
    if (kind === 'empty') shadow.items = [];
    render(<OrderSummary {...props} />);
    await click();
    expect(mocks.state.removeOrder).toHaveBeenCalledOnce();
  });
  it('rejects a shadow from another tenant before prompting', async () => {
    mocks.state.activeOrders.get('QA-REMOTE-1').restaurantCloudTenantId = 'tenant-2';
    render(<OrderSummary {...props} />);
    await click();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.state.removeOrder).not.toHaveBeenCalled();
  });
  it('does not prompt or mutate when actor authority is locked', async () => {
    mocks.capture.mockImplementation(() => { throw new Error('locked'); });
    render(<OrderSummary {...props} />);
    await click();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.state.removeOrder).not.toHaveBeenCalled();
  });
  it('separates origin exit from destructive cancellation', async () => {
    const shadow = mocks.state.activeOrders.get('QA-REMOTE-1');
    delete shadow.restaurantCloudHydrated;
    delete shadow.reservationAuthority;
    shadow.tableData = 'Mesa A';
    mocks.actor.permissions = ['refunds'];
    render(<OrderSummary {...props} />);
    expect(screen.queryByRole('button', { name: 'Cerrar revisión' })).not.toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Salir sin guardar' })));
    expect(mocks.state.discardTableEditSession).toHaveBeenCalledExactlyOnceWith(shadow.id, shadow);
    expect(mocks.state.cancelCurrentOrder).not.toHaveBeenCalled();
    expect(mocks.state.cancelOrder).not.toHaveBeenCalled();
    expect(mocks.state.removeOrder).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Cancelar mesa' })));
    expect(mocks.confirm).toHaveBeenLastCalledWith(
      'Esta acción cancelará la mesa y liberará sus reservas pendientes. No se registrará una venta. ¿Deseas continuar?',
      { title: 'Cancelar mesa', type: 'warning', confirmButtonText: 'Sí, cancelar mesa', cancelButtonText: 'Volver' }
    );
    expect(mocks.state.cancelOrder).toHaveBeenCalledOnce();
  });
  it('allows leaving an empty origin without refunds and hides destructive cancellation', async () => {
    const origin = mocks.state.activeOrders.get('QA-REMOTE-1');
    delete origin.restaurantCloudHydrated;
    delete origin.reservationAuthority;
    origin.orderType = 'table';
    origin.items = [];
    render(<OrderSummary {...props} />);
    expect(screen.queryByRole('button', { name: 'Cancelar mesa' })).not.toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Salir sin guardar' })));
    expect(mocks.refunds).not.toHaveBeenCalled();
    expect(mocks.state.discardTableEditSession).toHaveBeenCalledOnce();
  });
  it.each(['declined', 'actor', 'replacement', 'tab'])('rejects origin cancellation after %s confirmation change', async (kind) => {
    const origin = mocks.state.activeOrders.get('QA-REMOTE-1');
    delete origin.restaurantCloudHydrated;
    delete origin.reservationAuthority;
    origin.tableData = 'Mesa A';
    mocks.actor.permissions = ['refunds'];
    const actor = { assertCurrent: vi.fn() };
    mocks.refunds.mockReturnValue(actor);
    let resolve;
    mocks.confirm.mockImplementation(() => new Promise((done) => { resolve = done; }));
    render(<OrderSummary {...props} />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Cancelar mesa' })));
    if (kind === 'actor') actor.assertCurrent.mockImplementation(() => { throw new Error('stale'); });
    if (kind === 'replacement') mocks.state.activeOrders.set(origin.id, { ...origin });
    if (kind === 'tab') mocks.state.currentOrderId = 'other';
    await act(async () => resolve(kind !== 'declined'));
    expect(mocks.state.cancelOrder).not.toHaveBeenCalled();
  });
  it('keeps cloud settlement available while hiding the split callback', () => {
    render(<OrderSummary {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cobrar' }));
    expect(screen.queryByRole('button', { name: 'Dividir Cuenta' })).not.toBeInTheDocument();
    expect(props.onOpenPayment).toHaveBeenCalledOnce();
    expect(props.onOpenSplit).not.toHaveBeenCalled();
  });

  it('shows the bound immutable discount and total instead of current cart values after hydration', async () => {
    const tenant = { opaqueId: 'tenant-1', databaseName: 'tenant-db' };
    mocks.actor = { ...mocks.actor, actorKey: 'staff:staff-1', deviceRef: 'device-1', generation: 3, tenant };
    const order = {
      id: 'protected-order', isLockedForCheckout: true, checkoutAttemptId: 'attempt-ref',
      checkoutFinancialIntentId: 'intent-ref', checkoutFinancialIdempotencyKey: 'key',
      items: [{ id: 'draft-line', name: 'Stale cart line', price: 100, quantity: 1 }]
    };
    mocks.state = { ...mocks.state, currentOrderId: order.id, activeOrders: new Map([[order.id, order]]), getTotalPrice: () => 100 };
    const readIntent = vi.fn().mockResolvedValue({
      id: 'intent-ref', idempotencyKey: 'key', status: 'BLOCKED',
      originActorKey: mocks.actor.actorKey, originDeviceRef: mocks.actor.deviceRef,
      originTenantOpaqueId: tenant.opaqueId, originTenantDatabaseName: tenant.databaseName,
      requestPayload: {
        sale: { local_sale_id: order.id, customer_name: 'Cliente de prueba', discount_total: 10, total: 90 },
        items: [{ id: 'snapshot-line', quantity: 1, product_name: 'Producto de prueba', unit_price: 100,
          line_total: 90, discount_amount: 10, discount: { reason: 'Motivo libre' } }],
        payments: [{ id: 'payment', method: 'cash', amount: 90 }]
      }
    });
    mocks.table.mockReturnValue({ get: readIntent });

    render(<OrderSummary {...props} />);
    expect(await screen.findByText('Cliente Cliente de prueba')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Resultado incierto; el pedido sigue bloqueado');
    expect(screen.getByRole('status')).not.toHaveClass('checkout-protected-notice--info');
    expect(screen.queryByText(/Todavía no se ha registrado ningún cobro/)).not.toBeInTheDocument();
    expect(screen.getByText(/Motivo libre/)).toBeInTheDocument();
    expect(screen.getByText('Total protegido')).toHaveTextContent('$90');
    expect(screen.getByText('attempt-ref')).toBeInTheDocument();
    expect(screen.getByText('intent-ref')).toBeInTheDocument();
    expect(screen.queryByText('Stale cart line')).not.toBeInTheDocument();
    expect(readIntent).toHaveBeenCalledWith('intent-ref');
  });

  it.each([['desktop', false], ['mobile', true]])(
    'keeps pending checkout confirmation visible for an empty order on %s',
    (_viewport, isMobileModal) => {
      const protectedOrder = {
        id: 'protected-order-1',
        checkoutDraft: true,
        isSaved: false,
        isLockedForCheckout: true,
        checkoutAttemptId: 'attempt-reference-1',
        checkoutFinancialIntentId: 'financial-intent-reference-1',
        checkoutFinancialIdempotencyKey: 'private-idempotency-key',
        items: []
      };
      mocks.state = {
        ...mocks.state,
        currentOrderId: protectedOrder.id,
        activeOrders: new Map([[protectedOrder.id, protectedOrder]])
      };
      const onOpenPayment = vi.fn();

      render(<OrderSummary {...props} isMobileModal={isMobileModal} onOpenPayment={onOpenPayment} />);

      expect(screen.getByRole('status')).toHaveTextContent('Pedido protegido; estado por verificar');
      expect(screen.getByText('financial-intent-reference-1')).toBeInTheDocument();
      expect(screen.getByText(/Las partidas no están disponibles en esta vista local/)).toBeInTheDocument();
      expect(screen.queryByText('Total')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Verificar estado del cobro' }));
      expect(onOpenPayment).toHaveBeenCalledOnce();
    }
  );

  it.each([
    ['preparing', 'Preparando el pago'],
    ['prescription', 'Captura de receta'],
    ['confirmation', 'Pago pendiente de confirmación'],
    ['validating', 'Validando el pedido'],
    ['quickCaja', 'Apertura de caja pendiente']
  ])('shows %s only for the active owned attempt', (phase, title) => {
    mocks.actor = { ...mocks.actor, ...presentationActor };
    const order = { id: 'ordinary', isLockedForCheckout: true, checkoutAttemptId: 'attempt', items: [{ id: 'p', name: 'Producto', price: 20, quantity: 1 }] };
    mocks.state = { ...mocks.state, currentOrderId: order.id, activeOrders: new Map([[order.id, order]]) };
    const presentation = { orderId: order.id, attemptId: 'attempt', ...presentationContext, phase };
    const view = render(<OrderSummary {...props} showRestaurantActions={false} checkoutPresentation={presentation} />);
    expect(screen.getByRole('status')).toHaveTextContent(title);
    if (phase === 'confirmation') {
      expect(screen.getByRole('status')).toHaveTextContent('Tu carrito está protegido temporalmente mientras preparas el pago. Todavía no se ha registrado ningún cobro. Puedes volver al carrito si necesitas hacer cambios.');
      expect(screen.getByRole('status')).toHaveClass('checkout-protected-notice--info');
    } else {
      expect(screen.getByRole('status')).not.toHaveClass('checkout-protected-notice--info');
      expect(screen.queryByText(/Todavía no se ha registrado ningún cobro/)).not.toBeInTheDocument();
    }
    expect(screen.getByRole('button', { name: 'Pago en preparación' })).toBeDisabled();
    expect(screen.queryByText('Verificar estado del cobro')).not.toBeInTheDocument();
    view.rerender(<OrderSummary {...props} showRestaurantActions={false} checkoutPresentation={{ ...presentation, actorGeneration: 2 }} />);
    expect(screen.getByRole('button', { name: 'Verificar estado del cobro' })).toBeEnabled();
    expect(screen.queryByText(/Todavía no se ha registrado ningún cobro/)).not.toBeInTheDocument();
    view.rerender(<OrderSummary {...props} showRestaurantActions={false} checkoutPresentation={{ ...presentation, tenantGeneration: 6 }} />);
    expect(screen.getByRole('button', { name: 'Verificar estado del cobro' })).toBeEnabled();
  });

  it('retains recovery for a financial reference even with stale preparation evidence', () => {
    mocks.actor = { ...mocks.actor, ...presentationActor };
    const order = { id: 'ordinary', isLockedForCheckout: true, checkoutAttemptId: 'attempt', checkoutFinancialIntentId: 'intent', items: [] };
    mocks.state = { ...mocks.state, currentOrderId: order.id, activeOrders: new Map([[order.id, order]]) };
    render(<OrderSummary {...props} checkoutPresentation={{ orderId: order.id, attemptId: 'attempt', ...presentationContext, phase: 'confirmation' }} />);
    expect(screen.getByRole('button', { name: 'Verificar estado del cobro' })).toBeEnabled();
    expect(screen.queryByText(/Todavía no se ha registrado ningún cobro/)).not.toBeInTheDocument();
  });

  it('shows processing after the confirmed attempt starts and restores recovery if its live evidence is lost', () => {
    mocks.actor = { ...mocks.actor, ...presentationActor };
    const order = { id: 'ordinary', isLockedForCheckout: true, checkoutAttemptId: 'attempt', checkoutSaleTimestamp: '2026-12-12T00:00:00Z', items: [] };
    mocks.state = { ...mocks.state, currentOrderId: order.id, activeOrders: new Map([[order.id, order]]) };
    const view = render(<OrderSummary {...props} checkoutPresentation={{ orderId: order.id, attemptId: 'attempt', ...presentationContext, phase: 'processing' }} />);
    expect(screen.getByRole('status')).toHaveTextContent('Procesando el cobro');
    expect(screen.queryByText(/Todavía no se ha registrado ningún cobro/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Procesando el cobro' })).toBeDisabled();
    view.rerender(<OrderSummary {...props} />);
    expect(screen.getByRole('button', { name: 'Verificar estado del cobro' })).toBeEnabled();
  });

  it('shows a durable historical review as parked instead of an active checkout', () => {
    mocks.actor = { ...mocks.actor, ...presentationActor };
    const protectedOrder = {
      id: 'ecom-historical-order',
      origin: 'ecommerce',
      ecommerceOrderId: 'historical-order',
      ecommerceLicenseIdentity: 'license-a',
      ecommerceFinancialReviewGeneration: 'review-generation-1',
      ecommerceFinancialReviewState: 'review_protected',
      ecommerceFinancialReview: {
        version: 1,
        kind: 'historical_protection',
        orderId: 'ecom-historical-order',
        ecommerceOrderId: 'historical-order',
        licenseIdentity: 'license-a',
        generation: 'review-generation-1',
        state: 'review_protected',
        financialMode: 'unknown',
        terminalResolution: null,
        protectedAt: '2026-12-11T12:00:00.000Z',
        protectedByActorKey: 'admin:device-a',
        protectedByDeviceRef: 'device-a'
      },
      isLockedForCheckout: true,
      checkoutAttemptId: 'attempt',
      items: []
    };
    mocks.state = {
      ...mocks.state,
      currentOrderId: protectedOrder.id,
      activeOrders: new Map([[protectedOrder.id, protectedOrder]])
    };

    render(<OrderSummary {...props} checkoutPresentation={{ orderId: protectedOrder.id, attemptId: 'attempt', ...presentationContext, phase: 'confirmation' }} />);

    expect(screen.getByRole('status')).toHaveTextContent('Revisión financiera protegida');
    expect(screen.getByRole('status')).toHaveTextContent('No agregues productos ni inicies otro cobro');
    expect(screen.getByRole('status')).not.toHaveClass('checkout-protected-notice--info');
    expect(screen.queryByText(/Todavía no se ha registrado ningún cobro/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Verificar estado del cobro' })).toBeInTheDocument();
    expect(screen.queryByText('Confirmando el cobro')).not.toBeInTheDocument();
  });
});
