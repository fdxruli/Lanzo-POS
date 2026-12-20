// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ECOMMERCE_CONVERSION_STATUS,
  ECOMMERCE_POS_CONVERSION_CONTRACT_VERSION
} from '../../../services/ecommerce/ecommercePosCheckoutConversion';
import {
  ecommerceCheckoutInitiationSingleFlightInternals,
  runEcommerceCheckoutInitiationSingleFlight
} from '../../../hooks/pos/ecommerceCheckoutInitiationSingleFlight';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  onCheckout: vi.fn(),
  updateOrder: vi.fn(),
  recover: vi.fn(),
  retry: vi.fn(),
  remote: vi.fn(),
  actorIdentity: vi.fn(() => 'admin:device'),
  contextIdentity: vi.fn(() => 'license:LIC-1'),
  appState: { licenseDetails: { license_key: 'LIC-1' } },
  state: {
    activeOrders: new Map(),
    updateOrder: vi.fn()
  }
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => mocks.navigate
}));

vi.mock('../../../hooks/pos/useActiveOrders', () => ({
  useActiveOrders: Object.assign(
    (selector) => selector(mocks.state),
    { getState: () => mocks.state }
  )
}));

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: (selector) => selector(mocks.appState)
}));

vi.mock('../../../services/ecommerce/ecommercePosConversionService', () => ({
  ECOMMERCE_REMOTE_CONTRACT_PENDING: 'ECOMMERCE_REMOTE_CONVERSION_CONTRACT_PENDING',
  getEcommerceActorIdentity: (...args) => mocks.actorIdentity(...args),
  getEcommerceClaimIdentity: (order) => order?.ecommerceClaimIdentity || null,
  getEcommercePosConversionRemoteState: (...args) => mocks.remote(...args),
  recoverEcommercePosConversion: (...args) => mocks.recover(...args),
  retryEcommerceConversionConfirmation: (...args) => mocks.retry(...args),
  updateEcommerceConversionState: (...args) => mocks.updateOrder(...args)
}));

vi.mock('../../../services/ecommerce/ecommercePosDraftService', async (importOriginal) => ({
  ...(await importOriginal()),
  getEcommercePosContextIdentity: (...args) => mocks.contextIdentity(...args)
}));

import EcommercePosConversionPanel from '../EcommercePosConversionPanel';

const modalOwner = (order) => ({
  expectedOrderId: order.id,
  expectedCheckoutAttemptId: order.ecommerceCanonicalCheckoutAttemptId,
  actorKey: order.ecommerceConversionActorIdentity,
  conversionAttemptId: order.ecommerceConversionAttemptId,
  contextIdentity: order.ecommerceLicenseIdentity
});

const createOrder = (overrides = {}) => ({
  id: 'ecom-order-1',
  origin: 'ecommerce',
  ecommerceOrderId: 'order-1',
  ecommerceOrderCode: 'EC-0001',
  ecommerceDraftStatus: 'prepared',
  ecommerceLicenseIdentity: 'license:LIC-1',
  ecommerceInventoryStatus: 'ready',
  ecommerceInventoryResolvedAt: '2026-07-11T20:00:00.000Z',
  ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.IDLE,
  ecommerceRemoteContractVersion: ECOMMERCE_POS_CONVERSION_CONTRACT_VERSION,
  ecommerceRemoteClaimOwned: true,
  ecommerceRemoteClaimValid: true,
  ecommerceRemoteConversionStatus: 'idle',
  ecommerceRemoteConversionOwned: false,
  ecommerceOperationalStatus: 'preparing',
  ...overrides
});

const createDeferred = () => {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
};

const waitForRemoteVerification = async () => {
  await waitFor(() => expect(mocks.remote).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Verificando…' })).not.toBeInTheDocument());
};

beforeEach(() => {
  vi.clearAllMocks();
  ecommerceCheckoutInitiationSingleFlightInternals.resetEcommerceCheckoutInitiations();
  mocks.updateOrder.mockReset();
  mocks.recover.mockReset();
  mocks.remote.mockReset();
  mocks.retry.mockReset();
  mocks.actorIdentity.mockReset().mockReturnValue('admin:device');
  mocks.contextIdentity.mockReset().mockReturnValue('license:LIC-1');
  mocks.state.updateOrder = mocks.updateOrder;
  mocks.recover.mockResolvedValue({ success: true, changed: false });
  mocks.retry.mockResolvedValue({ success: true });
  mocks.remote.mockResolvedValue({
    success: true,
    remoteContractVersion: ECOMMERCE_POS_CONVERSION_CONTRACT_VERSION,
    claimOwned: true,
    claimValid: true,
    conversionStatus: 'idle',
    conversionOwned: false,
    convertedSaleId: null
  });
});

afterEach(() => {
  cleanup();
});

describe('EcommercePosConversionPanel', () => {
  it('blocks checkout when inventory requires attention', async () => {
    const order = createOrder({ ecommerceInventoryStatus: 'conflict' });
    mocks.state.activeOrders = new Map([[order.id, order]]);

    render(<EcommercePosConversionPanel order={order} onCheckout={mocks.onCheckout} />);
    await waitForRemoteVerification();

    expect(screen.getByText('Inventario: Requiere atención')).toBeInTheDocument();
    expect(screen.getByText(/En preparaci/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cobrar pedido' })).toBeDisabled();
    expect(screen.getByText('Resuelve el inventario antes de cobrar.')).toBeInTheDocument();
  });

  it('keeps checkout blocked while the remote conversion contract is pending', async () => {
    const order = createOrder({
      ecommerceRemoteContractVersion: 0,
      ecommerceRemoteClaimOwned: false,
      ecommerceRemoteClaimValid: false,
      ecommerceRemoteConversionStatus: 'unknown',
      ecommerceCheckoutGateCode: 'ECOMMERCE_REMOTE_CONVERSION_CONTRACT_PENDING'
    });
    mocks.state.activeOrders = new Map([[order.id, order]]);
    mocks.remote.mockResolvedValue({
      success: false,
      code: 'ECOMMERCE_REMOTE_CONVERSION_CONTRACT_PENDING',
      remoteContractVersion: 0,
      message: 'El contrato remoto todavía no está disponible.'
    });

    render(<EcommercePosConversionPanel order={order} onCheckout={mocks.onCheckout} />);
    await waitForRemoteVerification();

    expect(screen.getByRole('button', { name: 'Cobrar pedido' })).toBeDisabled();
    expect(screen.getByText(/seguirá bloqueado hasta aplicar y validar el contrato remoto/i)).toBeInTheDocument();
  });

  it('blocks a reservation whose owner cannot be established from the response', async () => {
    const order = createOrder({
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceRemoteConversionOwned: false
    });
    mocks.state.activeOrders = new Map([[order.id, order]]);

    render(<EcommercePosConversionPanel order={order} onCheckout={mocks.onCheckout} />);
    await waitForRemoteVerification();

    expect(screen.getByRole('button', { name: 'Cobrar pedido' })).toBeDisabled();
    expect(screen.getByText(/propiedad de la reserva remota no está acreditada/i)).toBeInTheDocument();
  });

  it('enables only the controlled checkout for a prepared and remotely idle order', async () => {
    const order = createOrder();
    mocks.state.activeOrders = new Map([[order.id, order]]);

    render(<EcommercePosConversionPanel order={order} onCheckout={mocks.onCheckout} />);
    await waitForRemoteVerification();

    const button = screen.getByRole('button', { name: 'Cobrar pedido' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(mocks.onCheckout).toHaveBeenCalledTimes(1);
  });

  it('shows immediate starting feedback only while the single-flight is live', async () => {
    const deferred = createDeferred();
    const order = createOrder({
      ecommerceCheckoutInitiationStatus: 'starting',
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.VALIDATING,
      ecommerceRemoteStateVerifiedAt: '2026-12-07T00:00:00.000Z',
      ecommerceRemoteDraftStatus: 'prepared'
    });
    mocks.state.activeOrders = new Map([[order.id, order]]);
    const operation = runEcommerceCheckoutInitiationSingleFlight({
      orderId: order.id,
      run: () => deferred.promise
    });

    render(<EcommercePosConversionPanel order={order} onCheckout={mocks.onCheckout} />);

    expect(screen.getAllByText('Iniciando cobro…').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Iniciando cobro…' })).toBeDisabled();
    expect(screen.getByText('Iniciando cobro…', { selector: 'summary strong' })).toBeInTheDocument();
    expect(screen.queryByText('Revisión necesaria')).not.toBeInTheDocument();
    expect(screen.queryByText(/conversionStatus|conversionOwned|conversionAttemptId|reservedSaleId|conversionKey/)).not.toBeInTheDocument();

    deferred.resolve({ success: true });
    await operation;
  });

  it('keeps a confirmed matching reservation quiet while its checkout acquisition is still completing', async () => {
    const deferred = createDeferred();
    const order = createOrder({
      ecommerceCheckoutInitiationStatus: 'starting',
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.VALIDATING,
      ecommerceConversionAttemptId: 'attempt-a',
      ecommerceConversionActorIdentity: 'admin:device',
      ecommerceCheckoutSnapshot: { ecommerceConversionKey: 'ecommerce:order-1' },
      ecommerceRemoteStateVerifiedAt: '2026-12-07T00:00:00.000Z',
      ecommerceRemoteDraftStatus: 'prepared',
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceRemoteConversionOwned: true,
      ecommerceRemoteConversionAttemptId: 'attempt-a',
      ecommerceRemoteReservedSaleId: 'ecom-order-1',
      ecommerceRemoteConversionKey: 'ecommerce:order-1',
      ecommerceCheckoutGateStatus: 'authorized',
      ecommerceCheckoutLockAttemptId: 'attempt-a',
      ecommerceCheckoutLockActorIdentity: 'admin:device',
      ecommerceCanonicalCheckoutAttemptId: 'checkout-attempt-a',
      checkoutAttemptId: 'checkout-attempt-a',
      isLockedForCheckout: true
    });
    mocks.state.activeOrders = new Map([[order.id, order]]);
    const operation = runEcommerceCheckoutInitiationSingleFlight({
      orderId: order.id,
      run: () => deferred.promise
    });

    render(<EcommercePosConversionPanel order={order} onCheckout={mocks.onCheckout} />);

    expect(screen.getByText('Iniciando cobro…', { selector: 'summary strong' })).toBeInTheDocument();
    expect(screen.queryByText('Revisión necesaria')).not.toBeInTheDocument();
    expect(screen.queryByText(/pendiente de recuperación/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reanudar cobro' })).not.toBeInTheDocument();

    deferred.resolve({ success: true });
    await operation;
  });

  it('keeps mismatched and indeterminate reservation warnings visible during acquisition', async () => {
    const deferred = createDeferred();
    const order = createOrder({
      ecommerceCheckoutInitiationStatus: 'starting',
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.VALIDATING,
      ecommerceConversionAttemptId: 'attempt-local',
      ecommerceRemoteStateVerifiedAt: '2026-12-07T00:00:00.000Z',
      ecommerceRemoteDraftStatus: 'prepared',
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceRemoteConversionOwned: true,
      ecommerceRemoteConversionAttemptId: 'attempt-other',
      ecommerceRemoteReservedSaleId: 'ecom-order-other',
      ecommerceRemoteConversionKey: 'ecommerce:order-other'
    });
    mocks.state.activeOrders = new Map([[order.id, order]]);
    const operation = runEcommerceCheckoutInitiationSingleFlight({
      orderId: order.id,
      run: () => deferred.promise
    });

    const { rerender } = render(<EcommercePosConversionPanel order={order} onCheckout={mocks.onCheckout} />);
    expect(screen.getByText(/pertenece a otro intento/i)).toBeInTheDocument();

    const indeterminateOrder = createOrder({
      ...order,
      ecommerceRemoteConversionStatus: 'unknown',
      ecommerceRemoteConversionOwned: false
    });
    mocks.state.activeOrders = new Map([[indeterminateOrder.id, indeterminateOrder]]);
    rerender(<EcommercePosConversionPanel order={indeterminateOrder} onCheckout={mocks.onCheckout} />);
    expect(screen.getByText(/no se pudo confirmar si la reserva remota fue liberada/i)).toBeInTheDocument();

    deferred.resolve({ success: true });
    await operation;
  });

  it('does not let a delayed idle read overwrite a newer acquired reservation', async () => {
    const deferred = createDeferred();
    const order = createOrder();
    mocks.state.activeOrders = new Map([[order.id, order]]);
    mocks.remote.mockReturnValueOnce(deferred.promise);
    mocks.updateOrder.mockImplementation((orderId, status, patch) => {
      const current = mocks.state.activeOrders.get(orderId);
      mocks.state.activeOrders.set(orderId, {
        ...current,
        ...patch,
        ecommerceConversionStatus: status
      });
    });

    const { rerender } = render(<EcommercePosConversionPanel order={order} onCheckout={mocks.onCheckout} />);
    await waitFor(() => expect(mocks.remote).toHaveBeenCalledTimes(1));

    const reservedOrder = createOrder({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommerceCheckoutLifecycleVersion: 1,
      ecommercePaymentConfirmedAt: null,
      ecommerceConversionAttemptId: 'attempt-new',
      ecommerceConversionActorIdentity: 'admin:device',
      ecommerceCheckoutSnapshot: { ecommerceConversionKey: 'ecommerce:order-1' },
      ecommerceRemoteStateVerifiedAt: '2026-12-07T00:01:00.000Z',
      ecommerceRemoteDraftStatus: 'prepared',
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceRemoteConversionOwned: true,
      ecommerceRemoteConversionAttemptId: 'attempt-new',
      ecommerceRemoteReservedSaleId: order.id,
      ecommerceRemoteConversionKey: 'ecommerce:order-1',
      ecommerceCheckoutGateStatus: 'authorized',
      ecommerceCheckoutLockAttemptId: 'attempt-new',
      ecommerceCheckoutLockActorIdentity: 'admin:device',
      ecommerceCanonicalCheckoutAttemptId: 'checkout-attempt-new',
      checkoutAttemptId: 'checkout-attempt-new',
      isLockedForCheckout: true
    });
    mocks.state.activeOrders.set(order.id, reservedOrder);

    await act(async () => {
      deferred.resolve({
        success: true,
        remoteContractVersion: ECOMMERCE_POS_CONVERSION_CONTRACT_VERSION,
        orderStatus: 'accepted',
        draftStatus: 'prepared',
        draftId: order.id,
        claimOwned: true,
        claimValid: true,
        conversionStatus: 'idle',
        conversionOwned: false,
        conversionAttemptId: null,
        reservedSaleId: null,
        conversionKey: null,
        convertedSaleId: null
      });
      await Promise.resolve();
    });

    expect(mocks.updateOrder).not.toHaveBeenCalled();
    expect(mocks.state.activeOrders.get(order.id)).toMatchObject({
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceRemoteConversionAttemptId: 'attempt-new',
      ecommerceRemoteReservedSaleId: order.id,
      ecommerceRemoteConversionKey: 'ecommerce:order-1'
    });
    rerender(<EcommercePosConversionPanel order={reservedOrder} onCheckout={mocks.onCheckout} />);
    expect(screen.getByRole('button', { name: 'Reanudar cobro' })).toBeEnabled();
  });

  it('does not project an old remote read after its tenant or actor changes', async () => {
    const deferred = createDeferred();
    const order = createOrder({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommerceCheckoutLifecycleVersion: 1,
      ecommerceConversionAttemptId: 'attempt-a',
      ecommerceConversionActorIdentity: 'admin:device',
      ecommerceCheckoutSnapshot: { ecommerceConversionKey: 'ecommerce:order-1' },
      ecommerceRemoteStateVerifiedAt: '2026-12-07T00:00:00.000Z',
      ecommerceRemoteDraftStatus: 'prepared',
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceRemoteConversionOwned: true,
      ecommerceRemoteConversionAttemptId: 'attempt-a',
      ecommerceRemoteReservedSaleId: 'ecom-order-1',
      ecommerceRemoteConversionKey: 'ecommerce:order-1'
    });
    mocks.state.activeOrders = new Map([[order.id, order]]);
    mocks.remote.mockReturnValueOnce(deferred.promise);
    mocks.updateOrder.mockImplementation((orderId, status, patch) => {
      const current = mocks.state.activeOrders.get(orderId);
      mocks.state.activeOrders.set(orderId, { ...current, ...patch, ecommerceConversionStatus: status });
    });

    render(<EcommercePosConversionPanel order={order} onCheckout={mocks.onCheckout} />);
    await waitFor(() => expect(mocks.remote).toHaveBeenCalledTimes(1));
    mocks.contextIdentity.mockReturnValue('license:OTHER');
    mocks.actorIdentity.mockReturnValue('admin:other-device');

    await act(async () => {
      deferred.resolve({
        success: true,
        remoteContractVersion: ECOMMERCE_POS_CONVERSION_CONTRACT_VERSION,
        orderStatus: 'accepted',
        draftStatus: 'prepared',
        draftId: order.id,
        claimOwned: true,
        claimValid: true,
        conversionStatus: 'idle',
        conversionOwned: false,
        conversionAttemptId: null,
        reservedSaleId: null,
        conversionKey: null,
        convertedSaleId: null
      });
      await Promise.resolve();
    });

    expect(mocks.updateOrder).not.toHaveBeenCalled();
    expect(mocks.state.activeOrders.get(order.id)).toMatchObject({
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceRemoteConversionAttemptId: 'attempt-a',
      ecommerceRemoteReservedSaleId: order.id,
      ecommerceRemoteConversionKey: 'ecommerce:order-1'
    });
  });

  it('shows a confirmed reservation as the active modal owner without offering recovery', () => {
    const order = createOrder({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommerceCheckoutLifecycleVersion: 1,
      ecommerceConversionAttemptId: 'attempt-a',
      ecommerceConversionActorIdentity: 'admin:device',
      ecommerceCheckoutSnapshot: { ecommerceConversionKey: 'ecommerce:order-1' },
      ecommerceRemoteStateVerifiedAt: '2026-12-07T00:00:00.000Z',
      ecommerceRemoteDraftStatus: 'prepared',
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceRemoteConversionOwned: true,
      ecommerceRemoteConversionAttemptId: 'attempt-a',
      ecommerceRemoteReservedSaleId: 'ecom-order-1',
      ecommerceRemoteConversionKey: 'ecommerce:order-1',
      ecommerceCheckoutGateStatus: 'authorized',
      ecommerceCheckoutLockAttemptId: 'attempt-a',
      ecommerceCheckoutLockActorIdentity: 'admin:device',
      ecommerceCanonicalCheckoutAttemptId: 'checkout-attempt-a',
      checkoutAttemptId: 'checkout-attempt-a',
      isLockedForCheckout: true
    });
    mocks.state.activeOrders = new Map([[order.id, order]]);

    render(<EcommercePosConversionPanel
      order={order}
      onCheckout={mocks.onCheckout}
      checkoutModalOwner={modalOwner(order)}
    />);

    expect(screen.getByText('Cobro en curso', { selector: 'summary strong' })).toBeInTheDocument();
    expect(screen.getByText('Este pedido ya tiene un cobro abierto. Continúa en el diálogo actual.')).toBeInTheDocument();
    expect(screen.queryByText(/pendiente de recuperación/i)).not.toBeInTheDocument();
    expect(screen.queryByText('Revisión necesaria')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reanudar cobro' })).not.toBeInTheDocument();
  });

  it('keeps the same authorized reservation across payment → cash opening → payment', async () => {
    const order = createOrder({
      ecommerceLicenseIdentity: 'license:LIC-1',
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommerceCheckoutLifecycleVersion: 1,
      ecommerceConversionAttemptId: 'attempt-a',
      ecommerceConversionActorIdentity: 'admin:device',
      ecommerceCheckoutSnapshot: { ecommerceConversionKey: 'ecommerce:order-1' },
      ecommerceRemoteStateVerifiedAt: '2026-12-07T00:00:00.000Z',
      ecommerceRemoteDraftStatus: 'prepared',
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceRemoteConversionOwned: true,
      ecommerceRemoteConversionAttemptId: 'attempt-a',
      ecommerceRemoteReservedSaleId: 'ecom-order-1',
      ecommerceRemoteConversionKey: 'ecommerce:order-1',
      ecommerceCheckoutGateStatus: 'authorized',
      ecommerceCheckoutLockAttemptId: 'attempt-a',
      ecommerceCheckoutLockActorIdentity: 'admin:device',
      ecommerceCanonicalCheckoutAttemptId: 'checkout-attempt-a',
      checkoutAttemptId: 'checkout-attempt-a',
      isLockedForCheckout: true
    });
    mocks.state.activeOrders = new Map([[order.id, order]]);

    mocks.remote.mockResolvedValue({
      success: true, claimOwned: true, claimValid: true, draftStatus: 'prepared',
      draftId: order.id, remoteContractVersion: ECOMMERCE_POS_CONVERSION_CONTRACT_VERSION,
      conversionStatus: 'reserved', conversionOwned: true, conversionAttemptId: 'attempt-a',
      reservedSaleId: order.id, conversionKey: 'ecommerce:order-1'
    });
    const owner = {
      expectedOrderId: order.id, expectedCheckoutAttemptId: 'checkout-attempt-a',
      actorKey: 'admin:device', contextIdentity: 'license:LIC-1', conversionAttemptId: 'attempt-a'
    };
    const view = (phase) => <div data-dialog={phase}>
      <EcommercePosConversionPanel order={order} onCheckout={mocks.onCheckout} checkoutModalOwner={owner} />
    </div>;
    const { rerender } = render(view('payment'));
    rerender(view('quickCaja'));
    await act(async () => {});
    expect(mocks.updateOrder).not.toHaveBeenCalledWith(order.id, 'payment_pending', expect.objectContaining({
      ecommerceCheckoutGateStatus: 'blocked'
    }));
    expect(mocks.recover).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Reanudar cobro' })).not.toBeInTheDocument();
    expect(screen.getByText('Cobro en curso', { selector: 'summary strong' })).toBeInTheDocument();
    rerender(view('payment'));
    expect(screen.getByText('Cobro en curso', { selector: 'summary strong' })).toBeInTheDocument();
  });

  it('does not keep checkout disabled for persisted starting and validating state without a live flight', async () => {
    const order = createOrder({
      ecommerceCheckoutInitiationStatus: 'starting',
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.VALIDATING
    });
    mocks.state.activeOrders = new Map([[order.id, order]]);

    render(<EcommercePosConversionPanel order={order} onCheckout={mocks.onCheckout} />);
    await waitForRemoteVerification();

    const button = screen.getByRole('button', { name: 'Cobrar pedido' });
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.queryByText('Iniciando cobro…')).not.toBeInTheDocument();
  });

  it('does not offer resume when local prepayment has no matching remote reservation', async () => {
    const order = createOrder({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommerceCheckoutLifecycleVersion: 1,
      ecommercePaymentConfirmedAt: null,
      ecommerceConversionAttemptId: 'attempt-a',
      ecommerceConversionActorIdentity: 'admin:device',
      ecommerceCheckoutSnapshot: { ecommerceConversionKey: 'ecommerce:order-1' },
      ecommerceRemoteStateVerifiedAt: '2026-12-06T12:00:00.000Z',
      ecommerceRemoteConversionStatus: 'idle',
      ecommerceRemoteConversionOwned: false,
      ecommerceRemoteConversionAttemptId: null,
      ecommerceRemoteReservedSaleId: null,
      ecommerceRemoteConversionKey: null,
      isLockedForCheckout: true,
      ecommerceCanonicalCheckoutAttemptId: 'checkout-attempt-a'
    });
    mocks.state.activeOrders = new Map([[order.id, order]]);

    render(<EcommercePosConversionPanel order={order} onCheckout={mocks.onCheckout} />);
    await waitForRemoteVerification();

    expect(screen.queryByRole('button', { name: 'Reanudar cobro' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pago pendiente' })).toBeDisabled();
    expect(screen.getByText(/conversionStatus/)).toBeInTheDocument();
    expect(screen.queryByText(/otro dispositivo o intento/i)).not.toBeInTheDocument();
  });

  it('offers resume only for the same remote reservation and conversion key', async () => {
    const order = createOrder({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommerceCheckoutLifecycleVersion: 1,
      ecommercePaymentConfirmedAt: null,
      ecommerceConversionAttemptId: 'attempt-a',
      ecommerceConversionActorIdentity: 'admin:device',
      ecommerceCheckoutSnapshot: { ecommerceConversionKey: 'ecommerce:order-1' },
      ecommerceRemoteStateVerifiedAt: '2026-12-06T12:00:00.000Z',
      ecommerceRemoteDraftStatus: 'prepared',
      ecommerceRemoteClaimOwned: true,
      ecommerceRemoteClaimValid: true,
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceRemoteConversionOwned: true,
      ecommerceRemoteConversionAttemptId: 'attempt-a',
      ecommerceRemoteReservedSaleId: 'ecom-order-1',
      ecommerceRemoteConversionKey: 'ecommerce:order-1'
    });
    mocks.state.activeOrders = new Map([[order.id, order]]);

    render(<EcommercePosConversionPanel order={order} onCheckout={mocks.onCheckout} />);
    await waitForRemoteVerification();

    expect(screen.getByRole('button', { name: 'Reanudar cobro' })).toBeEnabled();
    expect(screen.queryByText(/otro dispositivo o intento/i)).not.toBeInTheDocument();
  });

  it('keeps a dispatched sale protected and exposes FIN01 recovery', () => {
    const order = createOrder({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE,
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceRemoteConversionOwned: true,
      ecommerceRemoteStateVerifiedAt: '2026-12-20T12:00:00.000Z',
      ecommerceRemoteDraftStatus: 'released',
      ecommerceRemoteClaimOwned: false,
      ecommerceRemoteClaimValid: false,
      ecommercePaymentConfirmedAt: '2026-12-20T12:01:00.000Z',
      checkoutFinancialIntentId: 'intent-original'
    });
    mocks.state.activeOrders = new Map([[order.id, order]]);

    render(<EcommercePosConversionPanel order={order} onCheckout={mocks.onCheckout} />);

    expect(screen.getAllByText('Registrando venta…')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Verificar o recuperar FIN01' })).toBeEnabled();
    expect(screen.queryByText('Reserva ecommerce liberada')).not.toBeInTheDocument();
  });

  it('does not run automatic recovery while the payment modal owns checkout', async () => {
    const order = createOrder({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceRemoteConversionOwned: true,
      isLockedForCheckout: true,
      ecommerceCanonicalCheckoutAttemptId: 'checkout-attempt-1',
      checkoutAttemptId: 'checkout-attempt-1',
      ecommerceConversionActorIdentity: 'admin:device'
    });
    mocks.state.activeOrders = new Map([[order.id, order]]);

    render(<EcommercePosConversionPanel order={order} onCheckout={mocks.onCheckout} checkoutModalOwner={modalOwner(order)} />);

    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.recover).not.toHaveBeenCalled();
    expect(mocks.remote).not.toHaveBeenCalled();
  });

  it('revalidates a persisted prepayment reservation after reload and offers resume only for that owner', async () => {
    const order = createOrder({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
      ecommerceCheckoutLifecycleVersion: 1,
      ecommercePaymentConfirmedAt: null,
      ecommerceConversionAttemptId: 'attempt-a',
      ecommerceConversionActorIdentity: 'admin:device',
      ecommerceCheckoutSnapshot: { ecommerceConversionKey: 'ecommerce:order-1' },
      ecommerceRemoteStateVerifiedAt: '2026-12-06T12:00:00.000Z',
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceRemoteConversionOwned: false,
      ecommerceRemoteConversionAttemptId: 'attempt-a',
      ecommerceRemoteReservedSaleId: 'ecom-order-1',
      ecommerceRemoteConversionKey: 'ecommerce:order-1',
      isLockedForCheckout: true,
      ecommerceCanonicalCheckoutAttemptId: 'checkout-attempt-a',
      checkoutAttemptId: 'checkout-attempt-a'
    });
    mocks.state.activeOrders = new Map([[order.id, order]]);
    mocks.remote.mockResolvedValue({
      success: true,
      remoteContractVersion: ECOMMERCE_POS_CONVERSION_CONTRACT_VERSION,
      orderStatus: 'accepted',
      draftStatus: 'prepared',
      draftId: order.id,
      claimOwned: true,
      claimValid: true,
      conversionStatus: 'reserved',
      conversionOwned: true,
      conversionAttemptId: 'attempt-a',
      reservedSaleId: order.id,
      conversionKey: 'ecommerce:order-1',
      convertedSaleId: null
    });
    mocks.updateOrder.mockImplementation((orderId, status, patch) => {
      const current = mocks.state.activeOrders.get(orderId);
      mocks.state.activeOrders.set(orderId, {
        ...current,
        ...patch,
        ecommerceConversionStatus: status
      });
    });

    const { rerender } = render(<EcommercePosConversionPanel order={order} onCheckout={mocks.onCheckout} />);

    await waitFor(() => expect(mocks.recover).toHaveBeenCalledWith({ orderId: order.id }));
    await waitFor(() => expect(mocks.remote).toHaveBeenCalled());
    const verifiedOrder = mocks.state.activeOrders.get(order.id);
    expect(verifiedOrder).toMatchObject({
      ecommerceRemoteClaimOwned: true,
      ecommerceRemoteClaimValid: true,
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceRemoteConversionOwned: true,
      ecommerceRemoteConversionAttemptId: 'attempt-a',
      ecommerceRemoteReservedSaleId: order.id,
      ecommerceRemoteConversionKey: 'ecommerce:order-1'
    });

    rerender(<EcommercePosConversionPanel order={verifiedOrder} onCheckout={mocks.onCheckout} />);

    expect(screen.getByRole('button', { name: 'Reanudar cobro' })).toBeEnabled();
    expect(mocks.remote).toHaveBeenCalledTimes(1);
  });

  it('shows only confirmation recovery after a sale exists', async () => {
    const order = createOrder({
      ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.CONFIRMATION_PENDING,
      ecommerceRemoteConversionStatus: 'reserved',
      ecommerceRemoteConversionOwned: true,
      ecommerceConvertedSaleId: 'sale-1'
    });
    mocks.state.activeOrders = new Map([[order.id, order]]);
    mocks.remote.mockResolvedValue({
      success: true,
      remoteContractVersion: ECOMMERCE_POS_CONVERSION_CONTRACT_VERSION,
      draftStatus: 'none',
      claimOwned: false,
      claimValid: false,
      conversionStatus: 'completed',
      conversionOwned: false,
      convertedSaleId: 'sale-1'
    });

    render(<EcommercePosConversionPanel order={order} onCheckout={mocks.onCheckout} />);

    expect(screen.queryByRole('button', { name: 'Cobrar pedido' })).not.toBeInTheDocument();
    expect(screen.getByText('La venta fue registrada, pero falta confirmar el pedido online.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reintentar confirmación' })).toBeEnabled());
    expect(screen.queryByRole('button', { name: 'Dejar pendiente y continuar vendiendo' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Reintentar confirmación' }));
    await waitFor(() => expect(mocks.retry).toHaveBeenCalledWith({ orderId: order.id }));
    expect(mocks.onCheckout).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Ver venta' }));
    expect(mocks.navigate).toHaveBeenCalledWith('/ventas', { state: { saleId: 'sale-1' } });
  });
});
