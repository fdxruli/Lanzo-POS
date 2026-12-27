// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadData: vi.fn(),
  saveDataSafe: vi.fn(),
  saveCustomer: vi.fn(),
  loggerError: vi.fn(),
  getLoyaltyCustomerSummary: vi.fn(),
  activeOrder: null,
  catalog: new Map(),
  actorController: null,
  licenseDetails: { valid: true, plan_code: 'pro_monthly', license_key: 'license-1', license_id: 'license-id-1', features: { cloud_sales_cashier: true } },
  companyProfile: null,
  appStatus: 'ready',
  licenseStatus: 'active',
  licenseValidation: null,
  gracePeriodEnds: null,
  useRealCloudCashierCheck: false,
  tenantReadiness: { ready: true, runtime: { opaqueId: 'tenant-1', databaseName: 'tenant-1', generation: 1 } },
  actorSnapshot: {
    status: 'granted', actorKey: 'staff:cashier-1', actorId: 'cashier-1', actorType: 'staff',
    sessionId: 'session-1', generation: 1, permissions: ['pos'],
    tenant: { opaqueId: 'tenant-1', databaseName: 'tenant-1' }
  }
}));

vi.mock('../../../services/database', () => ({
  loadData: (store, key) => store === 'menu' ? Promise.resolve(mocks.catalog.get(key) || null) : mocks.loadData(store, key),
  saveDataSafe: (...args) => mocks.saveDataSafe(...args),
  DB_ERROR_CODES: { CONSTRAINT_VIOLATION: 'CONSTRAINT_VIOLATION' },
  STORES: { CUSTOMERS: 'customers', SALES: 'sales', MENU: 'menu', PRODUCT_BATCHES: 'product_batches' },
  db: {
    table: () => ({
      where: () => ({
        equals: () => ({ toArray: vi.fn().mockResolvedValue([]) })
      })
    })
  }
}));

vi.mock('../../../services/Logger', () => ({
  default: { error: (...args) => mocks.loggerError(...args) }
}));

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: (selector) => selector({
    licenseDetails: mocks.licenseDetails,
    companyProfile: mocks.companyProfile,
    appStatus: mocks.appStatus,
    licenseStatus: mocks.licenseStatus,
    licenseValidation: mocks.licenseValidation,
    gracePeriodEnds: mocks.gracePeriodEnds
  })
}));

vi.mock('../../../services/db/tenantRuntimeRouter', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getTenantRuntimeReadiness: () => mocks.tenantReadiness
  };
});

vi.mock('../../../services/auth/actorRuntimeController', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    actorRuntimeController: {
      capture: permission => {
        if (mocks.actorController) return mocks.actorController.capture(permission);
        // A captured handle is not a granted snapshot.
        const { actorKey, actorId, actorType, sessionId, generation, tenant } = mocks.actorSnapshot;
        return { actorKey, actorId, actorType, sessionId, generation, tenant,
          assertCurrent: vi.fn(() => mocks.actorSnapshot) };
      }
    }
  };
});
vi.mock('../../../services/auth/useActorRuntimeSnapshot', () => ({
  useActorRuntimeSnapshot: () => mocks.actorSnapshot
}));

vi.mock('../../../services/sync/syncConstants', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getLicenseKeyFromDetails: (details) => details?.license_key || null,
    isCloudSalesCashierEnabled: (details) => (
      mocks.useRealCloudCashierCheck ? actual.isCloudSalesCashierEnabled(details) : true
    )
  };
});

vi.mock('../../../services/salesCloud/salesCloudCashierService', () => ({
  salesCloudCashierService: { captureCashierAuthoritySnapshot: () => ({ dataAuthority: 'cloud' }) }
}));

vi.mock('../../../services/salesCloud/loyaltyWalletRepository', () => ({
  getLoyaltyCustomerSummary: (...args) => mocks.getLoyaltyCustomerSummary(...args)
}));

vi.mock('../../../hooks/pos/useActiveOrders', () => ({
  useActiveOrders: Object.assign(
    (selector) => selector({
      currentOrderId: mocks.activeOrder?.id || null,
      activeOrders: mocks.activeOrder ? new Map([[mocks.activeOrder.id, mocks.activeOrder]]) : new Map()
    }),
    {
      getState: () => ({
        currentOrderId: mocks.activeOrder?.id || null,
        activeOrders: mocks.activeOrder ? new Map([[mocks.activeOrder.id, mocks.activeOrder]]) : new Map()
      })
    }
  )
}));

vi.mock('../../../services/utils', () => ({ generateID: () => 'cust-quick' }));
vi.mock('../../../services/customers/customerRepository', () => ({ customerRepository: { saveCustomer: (...args) => mocks.saveCustomer(...args) } }));
vi.mock('../../../hooks/useDismissibleHistoryLayer', () => ({
  useDismissibleHistoryLayer: ({ onDismiss }) => onDismiss
}));

import PaymentModal from '../PaymentModal';
import { createActorRuntimeController } from '../../../services/auth/actorRuntimeController';
import { mapLocalCheckoutToCloudSale } from '../../../services/salesCloud/salesCloudCashierMapper';

const queryWalletBalance = (amount) => screen.queryByText((_, element) => (
  element?.tagName === 'P'
  && element.textContent?.replace(/\s+/g, ' ').trim() === `Saldo disponible: $${amount} MXN`
));

const walletPolicy = {
  redemption_enabled: true,
  maximum_redemption_percent: 20,
  excluded_product_ids: [],
  excluded_category_ids: [],
  excluded_laboratory_ids: []
};
const walletSummary = (overrides = {}) => ({
  success: true, available: true, program_status: 'active', can_redeem: true,
  spendable_balance: '120.00', minimum_available_balance: '10.00', policy_version: 4,
  policy: walletPolicy,
  ...overrides
});
const walletItem = (productId, amount, fields = {}) => ({
  id: productId, productId, categoryId: 'otc', catalogCategoryId: 'otc',
  requiresPrescription: false, prescriptionType: 'otc', cost: 1,
  price: amount, quantity: 1, ...fields
});
const walletOrder = (...items) => {
  for (const item of items) {
    if (!mocks.catalog.has(item.productId)) mocks.catalog.set(item.productId, {
      id: item.productId, categoryId: item.catalogCategoryId,
      requiresPrescription: item.requiresPrescription, prescriptionType: item.prescriptionType,
      cost: item.cost, syncStatus: 'synced', serverVersion: 1, lastSyncedAt: '2026-12-23T00:00:00Z'
    });
  }
  return { id: 'sale-wallet-test', items, saleDiscount: null,
    total: items.reduce((sum, item) => sum + Number(item.price || 0) * Number(item.quantity || 0), 0) };
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.activeOrder = null;
  mocks.catalog.clear();
  mocks.actorController = null;
  mocks.licenseDetails = { valid: true, plan_code: 'pro_monthly', license_key: 'license-1', license_id: 'license-id-1', features: { cloud_sales_cashier: true } };
  mocks.companyProfile = null;
  mocks.appStatus = 'ready';
  mocks.licenseStatus = 'active';
  mocks.licenseValidation = null;
  mocks.gracePeriodEnds = null;
  mocks.useRealCloudCashierCheck = false;
  mocks.tenantReadiness = { ready: true, runtime: { opaqueId: 'tenant-1', databaseName: 'tenant-1', generation: 1 } };
  mocks.actorSnapshot = {
    status: 'granted', actorKey: 'staff:cashier-1', actorId: 'cashier-1', actorType: 'staff',
    sessionId: 'session-1', generation: 1, permissions: ['pos'],
    tenant: { opaqueId: 'tenant-1', databaseName: 'tenant-1' }
  };
});

const startFiadoCheckout = async ({ total = 100, creditLimit = 0, debt = 500 } = {}) => {
  const user = userEvent.setup();
  const customer = { id: 'cust-due-date', name: 'Cliente prueba', phone: '5551112222', creditLimit, debt };
  const onConfirm = vi.fn().mockResolvedValue({ success: true });
  let resolveCustomers;
  const customerLoad = new Promise((resolve) => { resolveCustomers = resolve; });
  mocks.loadData.mockReturnValue(customerLoad);
  render(<PaymentModal show onClose={vi.fn()} onConfirm={onConfirm} total={total} />);

  await act(async () => {
    resolveCustomers([customer]);
    await customerLoad;
  });
  await user.click(screen.getByRole('button', { name: 'Fiado' }));
  await user.type(screen.getByLabelText('Asignar a Cliente (Obligatorio):'), 'Cliente');
  await user.click(await screen.findByText('Cliente prueba (5551112222)'));

  return {
    user,
    onConfirm,
    amount: screen.getByLabelText('Abono (Opcional):'),
    dueDate: screen.getByLabelText('Fecha de Vencimiento:'),
    confirm: screen.getByRole('button', { name: 'Confirmar Pago' }),
    form: screen.getByRole('button', { name: 'Confirmar Pago' }).closest('form')
  };
};

describe('PaymentModal', () => {
  it('mantiene la preferencia al seleccionar, cambiar y quitar cliente y la transmite al cobrar', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn().mockResolvedValue({ success: false });
    mocks.loadData.mockResolvedValue([
      { id: 'a', name: 'Cliente Alfa', phone: '111' },
      { id: 'b', name: 'Cliente Beta', phone: '222' }
    ]);
    render(<PaymentModal show onClose={vi.fn()} onConfirm={onConfirm} total={20} />);

    const receipt = screen.getByRole('checkbox', { name: 'Ofrecer comprobante como imagen al terminar' });
    expect(receipt).toBeVisible();
    expect(receipt).toBeChecked();
    receipt.focus();
    expect(receipt).toHaveFocus();
    await user.keyboard(' ');
    expect(receipt).not.toBeChecked();
    const customer = screen.getByLabelText('Asignar a Cliente (Opcional):');
    await user.type(customer, 'Alfa');
    await user.click(await screen.findByText('Cliente Alfa (111)'));
    expect(receipt).toBeVisible();
    expect(receipt).not.toBeChecked();
    await user.clear(customer);
    await user.type(customer, 'Beta');
    await user.click(await screen.findByText('Cliente Beta (222)'));
    expect(receipt).not.toBeChecked();
    await user.clear(customer);
    expect(receipt).not.toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Confirmar Pago' }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ customerId: null, sendReceipt: false })));
  });

  it('restablece la preferencia por defecto al abrir un nuevo cobro', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn().mockResolvedValue({ success: true });
    mocks.loadData.mockResolvedValue([]);
    const props = { onClose: vi.fn(), onConfirm, total: 20 };
    const { rerender } = render(<PaymentModal {...props} show />);
    await user.click(screen.getByRole('checkbox', { name: 'Ofrecer comprobante como imagen al terminar' }));
    rerender(<PaymentModal {...props} show={false} />);
    rerender(<PaymentModal {...props} show />);
    expect(screen.getByRole('checkbox', { name: 'Ofrecer comprobante como imagen al terminar' })).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Confirmar Pago' }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ sendReceipt: true })));
  });

  it('muestra los cuatro métodos de pago principales al abrir', async () => {
    mocks.loadData.mockResolvedValue([]);
    render(<PaymentModal show onClose={vi.fn()} onConfirm={vi.fn()} total={150} />);

    const methodGroup = await screen.findByRole('group', { name: 'Método de Pago:' });
    const methods = ['Efectivo', 'Tarjeta', 'Transferencia', 'Fiado'];

    methods.forEach((method) => expect(within(methodGroup).getByRole('button', { name: method })).toBeVisible());
    expect(within(methodGroup).getByRole('button', { name: 'Efectivo' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(methodGroup).getByRole('button', { name: 'Tarjeta' })).toHaveAttribute('aria-pressed', 'false');
  });

  it.each([
    ['Tarjeta', 'tarjeta'],
    ['Transferencia', 'transferencia']
  ])('confirma un pago directo completo con %s sin exigir cliente ni registrar efectivo', async (label, paymentMethod) => {
    const user = userEvent.setup();
    const onConfirm = vi.fn().mockResolvedValue({ success: true });
    mocks.loadData.mockResolvedValue([]);
    render(<PaymentModal show onClose={vi.fn()} onConfirm={onConfirm} total={150} />);

    const method = await screen.findByRole('button', { name: label });
    await user.click(method);

    expect(method).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('status')).toHaveTextContent(`Pago con ${label}`);
    expect(screen.getByRole('status')).toHaveTextContent('Total a cobrar: $150.00');
    expect(screen.getByRole('status')).toHaveTextContent('Saldo pendiente: $0.00');
    expect(screen.getByRole('status')).toHaveTextContent('LANZO POS no procesa cargos bancarios.');
    expect(screen.queryByLabelText('Monto Recibido:')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Abono (Opcional):')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Exacto ($150.00)' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirmar Pago' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Confirmar Pago' }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onConfirm.mock.calls[0][0]).toMatchObject({
      amountPaid: '150',
      receivedAmount: null,
      changeAmount: '0',
      customerId: null,
      paymentMethod,
      initialPaymentMethod: null,
      saldoPendiente: '0',
      dueDate: null
    });
  });

  it('limpia el estado financiero al cambiar entre los cuatro métodos', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn().mockResolvedValue({ success: true });
    mocks.loadData.mockResolvedValue([]);
    render(<PaymentModal show onClose={vi.fn()} onConfirm={onConfirm} total={150} />);

    const confirm = await screen.findByRole('button', { name: 'Confirmar Pago' });
    const cashAmount = screen.getByLabelText('Monto Recibido:');
    await user.clear(cashAmount);
    await user.type(cashAmount, '200');
    expect(screen.getByText('$50.00')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Fiado' }));
    expect(screen.getByLabelText('Abono (Opcional):')).toHaveValue('');
    expect(screen.getByLabelText('Fecha de Vencimiento:')).toBeRequired();
    expect(confirm).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Tarjeta' }));
    expect(screen.queryByLabelText('Abono (Opcional):')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Fecha de Vencimiento:')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Asignar a Cliente (Opcional):')).toBeInTheDocument();
    expect(confirm).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Transferencia' }));
    expect(screen.getByRole('status')).toHaveTextContent('Pago con Transferencia');
    expect(confirm).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Efectivo' }));
    expect(screen.getByLabelText('Monto Recibido:')).toHaveValue('150.00');
    expect(screen.queryByLabelText('Fecha de Vencimiento:')).not.toBeInTheDocument();
    expect(confirm).toBeEnabled();
    await user.click(confirm);

    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onConfirm.mock.calls[0][0]).toMatchObject({
      amountPaid: '150', receivedAmount: '150', changeAmount: '0', customerId: null,
      paymentMethod: 'efectivo', initialPaymentMethod: null, saldoPendiente: '0', dueDate: null
    });
  });

  it.each([
    ['below', 200, 50, true],
    ['equal', 150, 50, true],
    ['above', 149.99, 50, false],
    ['zero', 0, 0, false]
  ])('checks %s credit limit without changing historical debt', async (_case, creditLimit, debt, allowed) => {
    const { user, onConfirm, confirm } = await startFiadoCheckout({ creditLimit, debt });
    if (allowed) {
      expect(confirm).toBeEnabled();
      await user.click(confirm);
      await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
      expect(onConfirm.mock.calls[0][0]).toMatchObject({ paymentMethod: 'fiado', saldoPendiente: '100' });
    } else {
      expect(confirm).toBeDisabled();
      await user.click(confirm);
      expect(onConfirm).not.toHaveBeenCalled();
    }
    expect(mocks.saveDataSafe).not.toHaveBeenCalled();
    expect(mocks.saveCustomer).not.toHaveBeenCalled();
  });

  it('opens from a hydrated remote table total without starting a sale', async () => {
    const hydratedShadow = {
      restaurantCloudHydrated: true,
      total: 300,
      items: [{ id: 'pizza-qa', quantity: 1, price: 300 }]
    };
    const onConfirm = vi.fn();
    mocks.loadData.mockResolvedValue([]);

    render(<PaymentModal show onClose={vi.fn()} onConfirm={onConfirm} total={hydratedShadow.total} />);

    expect(await screen.findByRole('button', { name: 'Confirmar Pago' })).toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
  });

it('routes a fully paid Fiado as paid sale even with historical debt and zero limit', async () => {
    mocks.loadData.mockImplementation(async (store) => store === 'customers'
      ? [{ id:'synthetic-customer',name:'Sin credito',phone:'5551234567',creditLimit:0,debt:500 }]
      : []);
    const onConfirm=vi.fn().mockResolvedValue({success:true});
    render(<PaymentModal show onClose={vi.fn()} onConfirm={onConfirm} total={100}/>);
    fireEvent.click(await screen.findByRole('button',{name:'Fiado'}));
    fireEvent.change(screen.getByLabelText('Asignar a Cliente (Obligatorio):'),{target:{value:'Sin'}});
    fireEvent.click(await screen.findByText('Sin credito (5551234567)'));
    fireEvent.change(screen.getByLabelText('Abono (Opcional):'),{target:{value:'100'}});
    const confirm=screen.getByRole('button',{name:'Confirmar Pago'});
    await waitFor(()=>expect(confirm).toBeEnabled());fireEvent.click(confirm);
    await waitFor(()=>expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onConfirm.mock.calls[0][0]).toMatchObject({paymentMethod:'efectivo',amountPaid:'100',saldoPendiente:'0',dueDate:null});
  });
  it('leaves processing state when checkout resolves with a failure result', async () => {
    let resolveCheckout;
    const checkoutPromise = new Promise((resolve) => {
      resolveCheckout = resolve;
    });
    const onConfirm = vi.fn(() => checkoutPromise);
    mocks.loadData.mockResolvedValue([]);

    render(
      <PaymentModal
        show
        onClose={vi.fn()}
        onConfirm={onConfirm}
        total={57}
      />
    );

    const confirmButton = await screen.findByRole('button', { name: 'Confirmar Pago' });
    expect(confirmButton).toHaveClass('ui-button--success');
    expect(confirmButton).not.toHaveClass('ui-button--primary');
    await waitFor(() => expect(confirmButton).toBeEnabled());
    fireEvent.click(confirmButton);

    expect(screen.getByRole('button', { name: 'Procesando...' })).toBeDisabled();

    await act(async () => {
      resolveCheckout({ success: false, code: 'ECOMMERCE_STALE_CHECKOUT_ATTEMPT' });
      await checkoutPromise;
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Confirmar Pago' })).toBeEnabled();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('envía el efectivo recibido y el cambio al confirmar', async () => {
    const onConfirm = vi.fn().mockResolvedValue({ success: true });
    mocks.loadData.mockResolvedValue([]);

    render(
      <PaymentModal
        show
        onClose={vi.fn()}
        onConfirm={onConfirm}
        total={150}
      />
    );

    const amountInput = await screen.findByLabelText('Monto Recibido:');
    fireEvent.change(amountInput, { target: { value: '200' } });
    const confirmButton = await screen.findByRole('button', { name: 'Confirmar Pago' });
    await waitFor(() => expect(confirmButton).toBeEnabled());
    fireEvent.click(confirmButton);

    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    const paymentData = onConfirm.mock.calls[0][0];
    expect(Number(paymentData.amountPaid)).toBe(200);
    expect(Number(paymentData.receivedAmount)).toBe(200);
    expect(Number(paymentData.changeAmount)).toBe(50);
  });

  it('permite vaciar y pegar efectivo con coma sin cambiar la precisión del cambio', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn().mockResolvedValue({ success: true });
    mocks.loadData.mockResolvedValue([]);
    render(<PaymentModal show onClose={vi.fn()} onConfirm={onConfirm} total={57} />);
    const amount = await screen.findByLabelText('Monto Recibido:');
    await waitFor(() => expect(amount).toHaveValue('57.00'));
    await user.clear(amount);
    expect(amount).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Confirmar Pago' })).toBeDisabled();
    await user.paste('100,50');
    expect(amount).toHaveValue('100,50');
    amount.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 100 }));
    expect(amount).toHaveValue('100,50');
    await user.click(screen.getByRole('button', { name: 'Confirmar Pago' }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ amountPaid: '100.5', receivedAmount: '100.5', changeAmount: '43.5' })));
  });

  it('preserva deuda acumulada y reglas del abono para un cliente Fiado existente', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn().mockResolvedValue({ success: true });
    mocks.loadData.mockResolvedValue([{ id: 'cust-existing', name: 'Cliente existente', phone: '5551112222', creditLimit: 200, debt: 50 }]);
    render(<PaymentModal show onClose={vi.fn()} onConfirm={onConfirm} total={250} />);
    await user.click(screen.getByRole('button', { name: 'Fiado' }));
    await user.type(screen.getByLabelText('Asignar a Cliente (Obligatorio):'), 'existente');
    await user.click(await screen.findByText('Cliente existente (5551112222)'));
    expect(screen.getByRole('button', { name: 'Confirmar Pago' })).toBeDisabled();
    const amount = screen.getByLabelText('Abono (Opcional):');
    await user.type(amount, '100,00');
    expect(amount).toHaveValue('100,00');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirmar Pago' })).toBeEnabled());
    await user.selectOptions(screen.getByLabelText('Método del abono inicial:'), 'transferencia');
    await user.click(screen.getByRole('button', { name: 'Confirmar Pago' }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ customerId: 'cust-existing', paymentMethod: 'fiado', amountPaid: '100', initialPaymentMethod: 'transferencia', receivedAmount: null, saldoPendiente: '150', changeAmount: '0' })));
    expect(mocks.saveDataSafe).not.toHaveBeenCalled();
    expect(mocks.saveCustomer).not.toHaveBeenCalled();
  });

  it('keeps due date conditional to Fiado and allows the fully paid credit case', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn().mockResolvedValue({ success: true });
    mocks.loadData.mockResolvedValue([{ id: 'cust-paid', name: 'Cliente liquidado', phone: '5551212121', creditLimit: 100, debt: 0 }]);
    render(<PaymentModal show onClose={vi.fn()} onConfirm={onConfirm} total={100} />);

    expect(screen.queryByLabelText('Fecha de Vencimiento:')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Fiado' }));
    expect(screen.getByLabelText('Fecha de Vencimiento:')).toBeRequired();
    expect(screen.getByLabelText('Fecha de Vencimiento:')).not.toHaveValue('');
    await user.type(screen.getByLabelText('Asignar a Cliente (Obligatorio):'), 'liquidado');
    await user.click(await screen.findByText('Cliente liquidado (5551212121)'));
    fireEvent.change(screen.getByLabelText('Fecha de Vencimiento:'), { target: { value: '' } });
    expect(screen.getByRole('button', { name: 'Confirmar Pago' })).toBeDisabled();

    // FIN-01 routes a fully paid sale through its actual payment method. It
    // creates no new receivable and therefore needs no credit due date.
    await user.type(screen.getByLabelText('Abono (Opcional):'), '100');
    expect(screen.getByLabelText('Fecha de Vencimiento:')).not.toBeRequired();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirmar Pago' })).toBeEnabled());
    await user.selectOptions(screen.getByLabelText('Método del abono inicial:'), 'tarjeta');
    await user.click(screen.getByRole('button', { name: 'Confirmar Pago' }));

    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({
      customerId: 'cust-paid', paymentMethod: 'tarjeta', amountPaid: '100',
      saldoPendiente: '0', initialPaymentMethod: null, dueDate: null
    })));
    await user.click(screen.getByRole('button', { name: 'Efectivo' }));
    expect(screen.queryByLabelText('Fecha de Vencimiento:')).not.toBeInTheDocument();
  });

  it('crea y selecciona un cliente Fiado con límite explícito para el saldo después del abono', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn().mockResolvedValue({ success: true });
    mocks.loadData.mockResolvedValue([]);
    mocks.saveCustomer.mockResolvedValue({ success: true });
    render(<PaymentModal show onClose={vi.fn()} onConfirm={onConfirm} total={400} />);
    await user.click(screen.getByRole('button', { name: 'Fiado' }));
    await user.type(screen.getByLabelText('Abono (Opcional):'), '250');
    await user.click(screen.getByRole('button', { name: '+ Nuevo Cliente' }));
    await user.type(screen.getByLabelText('Nombre Completo *'), 'Nuevo para Fiado');
    await user.type(screen.getByLabelText('Teléfono *'), '5553334444');
    const credit = screen.getByLabelText('Límite de crédito *');
    expect(credit).toHaveValue('');
    await user.type(credit, '100');
    expect(screen.getByRole('alert')).toHaveTextContent('debe ser al menos $150.00');
    expect(screen.getByRole('button', { name: 'Guardar Cliente' })).toBeDisabled();
    await user.clear(credit);
    await user.type(credit, '150');
    await user.click(screen.getByRole('button', { name: 'Guardar Cliente' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Nuevo cliente' })).not.toBeInTheDocument());
    expect(mocks.saveCustomer).toHaveBeenCalledWith(expect.objectContaining({ id: 'cust-quick', creditLimit: 150, debt: 0 }), expect.objectContaining({
      existingCustomer: null, creditLimitContext: 'quick_add', minimumCreditLimit: 150
    }));
    expect(mocks.saveDataSafe).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Asignar a Cliente (Obligatorio):')).toHaveValue('Nuevo para Fiado - 5553334444');
    expect(screen.getByLabelText('Abono (Opcional):')).toHaveValue('250.00');
    expect(screen.getByRole('button', { name: 'Confirmar Pago' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Confirmar Pago' }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ customerId: 'cust-quick', amountPaid: '250', saldoPendiente: '150' })));
  });

  it('mantiene cliente existente y abono al cancelar el alta rápida', async () => {
    const user = userEvent.setup();
    mocks.loadData.mockResolvedValue([{ id: 'cust-existing', name: 'Cliente existente', phone: '5551112222', creditLimit: 500, debt: 0 }]);
    render(<PaymentModal show onClose={vi.fn()} onConfirm={vi.fn()} total={250} />);
    await user.click(screen.getByRole('button', { name: 'Fiado' }));
    await user.type(screen.getByLabelText('Asignar a Cliente (Obligatorio):'), 'existente');
    await user.click(await screen.findByText('Cliente existente (5551112222)'));
    await user.type(screen.getByLabelText('Abono (Opcional):'), '100');
    await user.click(screen.getByRole('button', { name: '+ Nuevo Cliente' }));
    await user.type(screen.getByLabelText('Nombre Completo *'), 'Descartado');
    await user.click(screen.getAllByRole('button', { name: 'Cancelar' })[1]);
    expect(screen.queryByRole('dialog', { name: 'Nuevo cliente' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Asignar a Cliente (Obligatorio):')).toHaveValue('Cliente existente - 5551112222');
    expect(screen.getByLabelText('Abono (Opcional):')).toHaveValue('100.00');
    expect(screen.getByRole('button', { name: 'Confirmar Pago' })).toBeEnabled();
    expect(mocks.saveDataSafe).not.toHaveBeenCalled();
  });

  it('mantiene el alta normal opcional sin crédito y bloquea un abono mayor al total', async () => {
    const user = userEvent.setup();
    mocks.loadData.mockResolvedValue([]);
    mocks.saveDataSafe.mockResolvedValue({ success: true });
    render(<PaymentModal show onClose={vi.fn()} onConfirm={vi.fn()} total={100} />);
    await user.click(screen.getByRole('button', { name: '+ Nuevo Cliente' }));
    expect(screen.queryByLabelText('Límite de crédito *')).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('Nombre Completo *'), 'Cliente sin crédito');
    await user.type(screen.getByLabelText('Teléfono *'), '5554445555');
    await user.click(screen.getByRole('button', { name: 'Guardar Cliente' }));
    await waitFor(() => expect(mocks.saveDataSafe).toHaveBeenCalledWith('customers', expect.objectContaining({ creditLimit: 0 })));
    await user.click(screen.getByRole('button', { name: 'Fiado' }));
    await user.type(screen.getByLabelText('Abono (Opcional):'), '101');
    expect(screen.getByText('El abono inicial no puede ser mayor al total.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirmar Pago' })).toBeDisabled();
  });

  it('C01/C10 confirma un Fiado totalmente pagado sin fecha mediante el envío normal del formulario', async () => {
    const { user, onConfirm, amount, dueDate, confirm, form } = await startFiadoCheckout();
    await user.type(amount, '100');
    fireEvent.change(dueDate, { target: { value: '' } });

    expect(dueDate).not.toBeRequired();
    expect(dueDate).not.toHaveAttribute('min');
    expect(confirm).toBeEnabled();
    expect(form.checkValidity()).toBe(true);
    await user.click(confirm);

    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onConfirm.mock.calls[0][0]).toMatchObject({
      paymentMethod: 'efectivo', amountPaid: '100', receivedAmount: '100',
      initialPaymentMethod: null, saldoPendiente: '0', dueDate: null
    });
  });

  it('C02 ignora una fecha antigua cuando el Fiado queda completamente pagado', async () => {
    const { user, onConfirm, amount, dueDate, confirm, form } = await startFiadoCheckout();
    await user.type(amount, '100');
    fireEvent.change(dueDate, { target: { value: '2000-01-01' } });

    expect(dueDate).not.toHaveAttribute('min');
    expect(form.checkValidity()).toBe(true);
    expect(confirm).toBeEnabled();
    await user.click(confirm);

    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onConfirm.mock.calls[0][0]).toMatchObject({ saldoPendiente: '0', dueDate: null });
  });

  it('C03 mantiene inválido un Fiado parcial sin fecha y conserva el abono', async () => {
    const { user, onConfirm, amount, dueDate, confirm, form } = await startFiadoCheckout({ creditLimit: 100, debt: 10 });
    await user.type(amount, '40');
    fireEvent.change(dueDate, { target: { value: '' } });

    expect(amount).toHaveValue('40');
    expect(dueDate).toBeRequired();
    expect(confirm).toBeDisabled();
    expect(form.checkValidity()).toBe(false);
    expect(screen.getByText('$60.00')).toBeInTheDocument();
    await user.click(confirm);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('C04 rechaza una fecha anterior cuando el Fiado conserva saldo pendiente', async () => {
    const { user, onConfirm, amount, dueDate, confirm, form } = await startFiadoCheckout({ creditLimit: 100, debt: 10 });
    await user.type(amount, '40');
    fireEvent.change(dueDate, { target: { value: '2000-01-01' } });

    expect(dueDate).toBeRequired();
    expect(dueDate).toHaveAttribute('min', new Date().toISOString().split('T')[0]);
    expect(form.checkValidity()).toBe(false);
    expect(confirm).toBeDisabled();
    await user.click(confirm);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('C05 confirma Fiado parcial con fecha válida y conserva saldo y vencimiento', async () => {
    const { user, onConfirm, amount, dueDate, confirm, form } = await startFiadoCheckout({ creditLimit: 100, debt: 10 });
    await user.type(amount, '40');

    expect(dueDate).toBeRequired();
    expect(form.checkValidity()).toBe(true);
    expect(confirm).toBeEnabled();
    const expectedDueDate = new Date(dueDate.value).toISOString();
    await user.click(confirm);

    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onConfirm.mock.calls[0][0]).toMatchObject({
      paymentMethod: 'fiado', amountPaid: '40', initialPaymentMethod: 'efectivo',
      receivedAmount: '40', saldoPendiente: '60', dueDate: expectedDueDate
    });
  });

  it('C06 hace opcional la fecha al pasar de Fiado parcial a totalmente pagado', async () => {
    const { user, onConfirm, amount, dueDate, confirm, form } = await startFiadoCheckout();
    await user.type(amount, '40');
    fireEvent.change(dueDate, { target: { value: '' } });
    expect(dueDate).toBeRequired();
    expect(form.checkValidity()).toBe(false);

    await user.clear(amount);
    await user.type(amount, '100');
    expect(dueDate).not.toBeRequired();
    expect(form.checkValidity()).toBe(true);
    expect(confirm).toBeEnabled();
    await user.click(confirm);

    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onConfirm.mock.calls[0][0]).toMatchObject({ saldoPendiente: '0', dueDate: null });
  });

  it('C07 vuelve a exigir una fecha al pasar de pago completo a Fiado parcial', async () => {
    const { user, onConfirm, amount, dueDate, confirm, form } = await startFiadoCheckout();
    await user.type(amount, '100');
    fireEvent.change(dueDate, { target: { value: '' } });
    expect(dueDate).not.toBeRequired();
    expect(form.checkValidity()).toBe(true);

    await user.clear(amount);
    await user.type(amount, '40');
    expect(dueDate).toBeRequired();
    expect(dueDate).toHaveAttribute('min', new Date().toISOString().split('T')[0]);
    expect(form.checkValidity()).toBe(false);
    expect(confirm).toBeDisabled();
    await user.click(confirm);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it.each([
    ['efectivo', 'efectivo', '100'],
    ['tarjeta', 'tarjeta', null],
    ['transferencia', 'transferencia', null]
  ])('C08 conserva el medio real %s cuando Fiado queda totalmente pagado', async (selectedMethod, expectedMethod, expectedReceived) => {
    const { user, onConfirm, amount, dueDate, confirm, form } = await startFiadoCheckout();
    await user.type(amount, '100');
    await user.selectOptions(screen.getByLabelText('Método del abono inicial:'), selectedMethod);
    fireEvent.change(dueDate, { target: { value: '' } });

    expect(form.checkValidity()).toBe(true);
    await user.click(confirm);
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onConfirm.mock.calls[0][0]).toMatchObject({
      paymentMethod: expectedMethod, amountPaid: '100', receivedAmount: expectedReceived,
      changeAmount: '0', initialPaymentMethod: null, saldoPendiente: '0', dueDate: null
    });
  });

  it('C09 conserva el input estricto ante un importe con más de dos decimales', async () => {
    mocks.loadData.mockResolvedValue([]);
    render(<PaymentModal show onClose={vi.fn()} onConfirm={vi.fn()} total={57} />);
    const amount = await screen.findByLabelText('Monto Recibido:');

    fireEvent.change(amount, { target: { value: '57.999' } });
    expect(amount).toHaveValue('57.00');
    expect(screen.getByRole('button', { name: 'Confirmar Pago' })).toBeEnabled();
  });

  it('C09 bloquea una segunda confirmación mientras la primera está pendiente', async () => {
    const user = userEvent.setup();
    let resolveCheckout;
    const pendingCheckout = new Promise((resolve) => { resolveCheckout = resolve; });
    const onConfirm = vi.fn(() => pendingCheckout);
    mocks.loadData.mockResolvedValue([]);
    render(<PaymentModal show onClose={vi.fn()} onConfirm={onConfirm} total={57} />);
    const confirm = await screen.findByRole('button', { name: 'Confirmar Pago' });

    await user.dblClick(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Procesando...' })).toBeDisabled();
    await act(async () => {
      resolveCheckout({ success: true });
      await pendingCheckout;
    });
  });
});

describe('ordinary Cloud mixed payment', () => {
  it('records applied cash and card in a single confirmation with cash-only change', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn().mockResolvedValue({ success: true });
    mocks.loadData.mockResolvedValue([]);
    render(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={onConfirm} total={150} />);
    await user.click(screen.getByRole('button', { name: 'Mixto' }));
    const confirm = screen.getByRole('button', { name: 'Confirmar Pago' });
    await user.type(screen.getByLabelText('Efectivo aplicado'), '50');
    await user.type(screen.getByLabelText('Efectivo recibido'), '60');
    expect(confirm).toBeDisabled();
    await user.type(screen.getByLabelText('Tarjeta', { selector: 'input' }), '100');
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      paymentMethod: 'mixed',
      ordinaryCloudMixed: true,
      amountPaid: '150',
      saldoPendiente: '0',
      changeAmount: '10',
      payments: [
        { method: 'cash', amount: '50', receivedAmount: '60', changeAmount: '10' },
        { method: 'card', amount: '100', receivedAmount: '100', changeAmount: '0' }
      ]
    }));
    const paymentData = onConfirm.mock.calls[0][0];
    const sale = { id: 'mixed-fixture', subtotal: 150, total: 150 };
    const request = mapLocalCheckoutToCloudSale({ sale, paymentData, inventoryEnabled: true });
    expect(request.sale).toMatchObject({ total: 150, balance_due: 0, payment_method: 'mixed', change_amount: 10 });
    expect(request.payments).toMatchObject([
      { id: 'mixed-fixture:payment:1', method: 'cash', amount: 50, received_amount: 60, change_amount: 10 },
      { id: 'mixed-fixture:payment:2', method: 'card', amount: 100, received_amount: 100, change_amount: 0 }
    ]);
  });

  it('allows card and transfer after removing the cash portion', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn().mockResolvedValue({ success: true });
    mocks.loadData.mockResolvedValue([]);
    render(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={onConfirm} total={150} />);
    await user.click(screen.getByRole('button', { name: 'Mixto' }));
    const cash = screen.getByLabelText('Efectivo aplicado');
    await user.type(cash, '50');
    await user.type(screen.getByLabelText('Efectivo recibido'), '60');
    await user.clear(cash);
    await user.type(screen.getByLabelText('Tarjeta', { selector: 'input' }), '100');
    const transfer = screen.getByLabelText('Transferencia', { selector: 'input' });
    await user.type(transfer, '51');
    const confirm = screen.getByRole('button', { name: 'Confirmar Pago' });
    expect(confirm).toBeDisabled();
    await user.clear(transfer);
    await user.type(transfer, '50');
    await user.click(confirm);
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      changeAmount: '0',
      payments: [
        { method: 'card', amount: '100', receivedAmount: '100', changeAmount: '0' },
        { method: 'transfer', amount: '50', receivedAmount: '50', changeAmount: '0' }
      ]
    }));
  });

  it('adds a wallet tender only for a redeemable Cloud customer and keeps the amount capped', async () => {
    const user = userEvent.setup();
    const customer = { id: 'wallet-customer', name: 'Cliente monedero', phone: '5552223333' };
    const onConfirm = vi.fn().mockResolvedValue({ success: true });
    mocks.activeOrder = walletOrder(walletItem('wallet-eligible-product', 100));
    mocks.loadData.mockResolvedValue([customer]);
    mocks.getLoyaltyCustomerSummary.mockResolvedValue(walletSummary());
    render(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={onConfirm} total={100} />);
    await user.type(screen.getByLabelText('Asignar a Cliente (Opcional):'), 'Cliente monedero');
    await user.click(await screen.findByText('Cliente monedero (5552223333)'));
    await user.click(screen.getByRole('button', { name: 'Mixto' }));
    const walletInput = await screen.findByLabelText('Monto a canjear del monedero');
    expect(screen.getAllByText(/Canje máximo estimado para las líneas elegibles/)).toHaveLength(1);
    await user.type(walletInput, '5');
    await user.type(screen.getByLabelText('Tarjeta', { selector: 'input' }), '95');

    const confirm = screen.getByRole('button', { name: 'Confirmar Pago' });
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({
      paymentMethod: 'mixed', customerId: 'wallet-customer', ordinaryCloudMixed: true,
      payments: [
        { method: 'card', amount: '95', receivedAmount: '95', changeAmount: '0' },
        { method: 'loyalty_wallet', amount: '5', receivedAmount: '5', changeAmount: '0' }
      ]
    }));
    expect(mocks.getLoyaltyCustomerSummary).toHaveBeenCalledTimes(2);
  });

  it('explains an exact server-confirmed eligibility rollback and offers other tenders', async () => {
    const user = userEvent.setup();
    mocks.activeOrder = walletOrder(walletItem('wallet-rejected-product', 100));
    mocks.loadData.mockResolvedValue([{ id: 'wallet-rejected-customer', name: 'Cliente rechazo', phone: '5552223333' }]);
    mocks.getLoyaltyCustomerSummary.mockResolvedValue(walletSummary());
    const onConfirm = vi.fn().mockRejectedValue({
      code: 'P0001',
      message: 'LOYALTY_REDEMPTION_LIMIT_EXCEEDED',
      details: 'LOY_LOYALTY_REDEMPTION_LIMIT_PRE_EFFECT_ROLLBACK_V1'
    });
    render(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={onConfirm} total={100} />);
    await user.type(screen.getByLabelText('Asignar a Cliente (Opcional):'), 'Cliente rechazo');
    await user.click(await screen.findByText('Cliente rechazo (5552223333)'));
    await user.click(screen.getByRole('button', { name: 'Mixto' }));
    await user.type(await screen.findByLabelText('Monto a canjear del monedero'), '5');
    await user.type(screen.getByLabelText('Tarjeta', { selector: 'input' }), '95');
    await user.click(screen.getByRole('button', { name: 'Confirmar Pago' }));

    expect(await screen.findByText(/Cloud rechazó y revirtió el canje.*reduce el monto del monedero o usa efectivo, tarjeta o transferencia/)).toBeInTheDocument();
    expect(screen.getByLabelText('Tarjeta', { selector: 'input' })).toBeEnabled();
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it('disables only the wallet for an uncategorized line and keeps external tenders usable', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn().mockResolvedValue({ success: true });
    mocks.activeOrder = walletOrder(walletItem('uncategorized-product', 100, {
      categoryId: null, catalogCategoryId: null
    }));
    mocks.loadData.mockResolvedValue([{ id: 'uncategorized-customer', name: 'Cliente sin categoría', phone: '5552223333' }]);
    mocks.getLoyaltyCustomerSummary.mockResolvedValue(walletSummary());
    render(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={onConfirm} total={100} />);
    await user.type(screen.getByLabelText('Asignar a Cliente (Opcional):'), 'Cliente sin categoría');
    await user.click(await screen.findByText('Cliente sin categoría (5552223333)'));
    await user.click(screen.getByRole('button', { name: 'Mixto' }));

    expect(await screen.findByText(/sin categoría acreditada/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Monto a canjear del monedero')).not.toBeInTheDocument();
    const card = screen.getByLabelText('Tarjeta', { selector: 'input' });
    expect(card).toBeEnabled();
    await user.type(screen.getByLabelText('Efectivo aplicado'), '50');
    await user.type(card, '50');
    await user.click(screen.getByRole('button', { name: 'Confirmar Pago' }));
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      customerId: 'uncategorized-customer',
      payments: [
        { method: 'cash', amount: '50', receivedAmount: '50', changeAmount: '0' },
        { method: 'card', amount: '50', receivedAmount: '50', changeAmount: '0' }
      ]
    }));
  });

  it.each(['admin', 'staff'])('dispatches a valid canje with a real %s ActorRuntime handle', async actorType => {
    const controller = createActorRuntimeController({
      getTenantAuthority: () => ({ opaqueId: 'tenant-qa', databaseName: 'db-qa', generation: 1 })
    });
    controller.beginAuthentication({ actorType });
    mocks.actorSnapshot = controller.grant({
      actorType, actorId: 'qa-id', sessionId: 'qa-session', permissions: ['pos'],
      authorizationExpiresAt: new Date(Date.now() + 60_000).toISOString()
    });
    mocks.actorController = controller;
    expect(controller.capture('pos')).not.toHaveProperty('status');
    const user = userEvent.setup();
    const onConfirm = vi.fn().mockResolvedValue({ success: true });
    mocks.activeOrder = walletOrder(walletItem('runtime-product', 100));
    mocks.loadData.mockResolvedValue([{ id: 'runtime-customer', name: 'Cliente runtime', phone: '5552223333' }]);
    mocks.getLoyaltyCustomerSummary.mockResolvedValue(walletSummary());
    render(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={onConfirm} total={100} />);
    await user.type(screen.getByLabelText('Asignar a Cliente (Opcional):'), 'Cliente runtime');
    await user.click(await screen.findByText('Cliente runtime (5552223333)'));
    await user.click(screen.getByRole('button', { name: 'Mixto' }));
    await user.type(await screen.findByLabelText('Monto a canjear del monedero'), '3');
    await user.type(screen.getByLabelText('Efectivo aplicado'), '97');
    await user.click(screen.getByRole('button', { name: 'Confirmar Pago' }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledOnce());
  });

  it('blocks the preflight when the real staff permission is revoked during the policy read', async () => {
    const controller = createActorRuntimeController({
      getTenantAuthority: () => ({ opaqueId: 'tenant-qa', databaseName: 'db-qa', generation: 1 })
    });
    controller.beginAuthentication({ actorType: 'staff' });
    mocks.actorSnapshot = controller.grant({ actorType: 'staff', actorId: 'qa-id', sessionId: 'qa-session', permissions: ['pos'] });
    mocks.actorController = controller;
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    let resolvePolicy;
    mocks.activeOrder = walletOrder(walletItem('revoked-product', 100));
    mocks.loadData.mockResolvedValue([{ id: 'runtime-customer', name: 'Cliente runtime', phone: '5552223333' }]);
    mocks.getLoyaltyCustomerSummary.mockResolvedValueOnce(walletSummary())
      .mockImplementationOnce(() => new Promise(resolve => { resolvePolicy = resolve; }));
    render(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={onConfirm} total={100} />);
    await user.type(screen.getByLabelText('Asignar a Cliente (Opcional):'), 'Cliente runtime');
    await user.click(await screen.findByText('Cliente runtime (5552223333)'));
    await user.click(screen.getByRole('button', { name: 'Mixto' }));
    await user.type(await screen.findByLabelText('Monto a canjear del monedero'), '3');
    await user.type(screen.getByLabelText('Tarjeta', { selector: 'input' }), '97');
    await user.click(screen.getByRole('button', { name: 'Confirmar Pago' }));
    await waitFor(() => expect(resolvePolicy).toBeTypeOf('function'));
    controller.refreshStaffPermissions({ captured: controller.capture('pos'), actorId: 'qa-id', permissions: [] });
    await act(async () => resolvePolicy(walletSummary()));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(await screen.findByText(/ACTOR_PERMISSION_DENIED/)).toBeInTheDocument();
  });

  it('rechecks the current policy and rejects a stale wallet amount before dispatch', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn().mockResolvedValue({ success: true });
    mocks.activeOrder = walletOrder(walletItem('policy-change-product', 100));
    mocks.loadData.mockResolvedValue([{ id: 'policy-change-customer', name: 'Cliente política', phone: '5552223333' }]);
    mocks.getLoyaltyCustomerSummary
      .mockResolvedValueOnce(walletSummary())
      .mockResolvedValueOnce(walletSummary({
        policy_version: 5,
        policy: { ...walletPolicy, maximum_redemption_percent: 2 }
      }));
    render(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={onConfirm} total={100} />);
    await user.type(screen.getByLabelText('Asignar a Cliente (Opcional):'), 'Cliente política');
    await user.click(await screen.findByText('Cliente política (5552223333)'));
    await user.click(screen.getByRole('button', { name: 'Mixto' }));
    await user.type(await screen.findByLabelText('Monto a canjear del monedero'), '5');
    await user.type(screen.getByLabelText('Tarjeta', { selector: 'input' }), '95');
    await user.click(screen.getByRole('button', { name: 'Confirmar Pago' }));
    expect(await screen.findByText(/máximo actualizado de \$2 MXN/)).toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(mocks.getLoyaltyCustomerSummary).toHaveBeenCalledTimes(2);
  });

  it('rechecks the cart after the policy request settles', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn().mockResolvedValue({ success: true });
    let resolveRevalidation;
    mocks.activeOrder = walletOrder(walletItem('cart-change-product', 100));
    mocks.loadData.mockResolvedValue([{ id: 'cart-change-customer', name: 'Cliente carrito', phone: '5552223333' }]);
    mocks.getLoyaltyCustomerSummary
      .mockResolvedValueOnce(walletSummary())
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRevalidation = resolve; }));
    render(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={onConfirm} total={100} />);
    await user.type(screen.getByLabelText('Asignar a Cliente (Opcional):'), 'Cliente carrito');
    await user.click(await screen.findByText('Cliente carrito (5552223333)'));
    await user.click(screen.getByRole('button', { name: 'Mixto' }));
    await user.type(await screen.findByLabelText('Monto a canjear del monedero'), '5');
    await user.type(screen.getByLabelText('Tarjeta', { selector: 'input' }), '95');
    const pendingConfirm = user.click(screen.getByRole('button', { name: 'Confirmar Pago' }));
    await waitFor(() => expect(mocks.getLoyaltyCustomerSummary).toHaveBeenCalledTimes(2));
    mocks.activeOrder = walletOrder(walletItem('cart-change-product', 100, { categoryId: 'changed' }));
    await act(async () => resolveRevalidation(walletSummary()));
    await pendingConfirm;

    expect(await screen.findByText(/carrito o el cliente cambió durante la validación/)).toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'draft',
      summary: { success: true, available: false, program_status: 'draft', can_redeem: false, spendable_balance: '0', entries: [] },
      status: 'Borrador', input: false
    },
    {
      label: 'active with redemption disabled',
      summary: { success: true, available: true, program_status: 'active', can_redeem: false, spendable_balance: '20', minimum_available_balance: '10' },
      status: 'Activo', input: false
    },
    {
      label: 'suspended with redemption permitted',
      summary: walletSummary({ available: true, program_status: 'suspended', spendable_balance: '20' }),
      status: 'Suspendido', input: true
    },
    {
      label: 'closed even if an inconsistent response claims redemption',
      summary: { success: true, available: false, program_status: 'closed', can_redeem: true, spendable_balance: '20', maximum_redemption_percent: 20 },
      status: 'Cerrado', input: false
    }
  ])('respects the server program state: $label', async ({ summary, status, input }) => {
    const user = userEvent.setup();
    mocks.activeOrder = walletOrder(walletItem('wallet-state-product', 100));
    mocks.loadData.mockResolvedValue([{ id: 'wallet-state-customer', name: 'Cliente estado', phone: '5552223333' }]);
    mocks.getLoyaltyCustomerSummary.mockResolvedValue(summary);
    render(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={vi.fn()} total={100} />);
    await user.type(screen.getByLabelText('Asignar a Cliente (Opcional):'), 'Cliente estado');
    await user.click(await screen.findByText('Cliente estado (5552223333)'));
    await user.click(screen.getByRole('button', { name: 'Mixto' }));

    expect(await screen.findByText(new RegExp(`Estado: ${status}`))).toBeInTheDocument();
    expect(Boolean(screen.queryByLabelText('Monto a canjear del monedero'))).toBe(input);
    expect(screen.getByLabelText('Tarjeta', { selector: 'input' })).toBeEnabled();
    if (status === 'Suspendido') {
      expect(screen.getByText(/no acumula nuevas recompensas/)).toBeInTheDocument();
    }
  });

  it('keeps mixed external payments available and retries a failed wallet summary', async () => {
    const user = userEvent.setup();
    mocks.activeOrder = walletOrder(walletItem('wallet-retry-product', 100));
    mocks.loadData.mockResolvedValue([{ id: 'wallet-retry-customer', name: 'Cliente reintento', phone: '5553334444' }]);
    mocks.getLoyaltyCustomerSummary
      .mockRejectedValueOnce(new Error('Network unavailable'))
      .mockResolvedValueOnce(walletSummary({ spendable_balance: '30.00' }));
    render(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={vi.fn()} total={100} />);
    await user.type(screen.getByLabelText('Asignar a Cliente (Opcional):'), 'Cliente reintento');
    await user.click(await screen.findByText('Cliente reintento (5553334444)'));
    await user.click(screen.getByRole('button', { name: 'Mixto' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('El pago mixto sigue disponible');
    expect(screen.getByLabelText('Tarjeta', { selector: 'input' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Reintentar consulta' }));
    expect(await screen.findByLabelText('Monto a canjear del monedero')).toBeInTheDocument();
  });

  it('clears the prior customer balance and draft amount while the new customer query is pending', async () => {
    const user = userEvent.setup();
    const firstCustomer = { id: 'wallet-customer-a', name: 'Cliente Alfa', phone: '5551111111' };
    const secondCustomer = { id: 'wallet-customer-b', name: 'Cliente Beta', phone: '5552222222' };
    mocks.activeOrder = walletOrder(walletItem('wallet-switch-product', 100));
    let resolveFirst;
    let resolveSecond;
    const firstRequest = new Promise((resolve) => { resolveFirst = resolve; });
    const secondRequest = new Promise((resolve) => { resolveSecond = resolve; });
    mocks.loadData.mockResolvedValue([firstCustomer, secondCustomer]);
    mocks.getLoyaltyCustomerSummary.mockImplementation(({ customerId }) => (
      customerId === firstCustomer.id ? firstRequest : secondRequest
    ));
    render(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={vi.fn()} total={100} />);

    const customerInput = screen.getByLabelText('Asignar a Cliente (Opcional):');
    await user.type(customerInput, 'Cliente Alfa');
    await user.click(await screen.findByText('Cliente Alfa (5551111111)'));
    await user.click(screen.getByRole('button', { name: 'Mixto' }));
    await screen.findByText('Consultando monedero de Cliente Alfa…');
    await act(async () => resolveFirst(walletSummary({ spendable_balance: '45.00' })));

    const firstWalletInput = await screen.findByLabelText('Monto a canjear del monedero');
    await user.type(firstWalletInput, '5');
    await user.clear(customerInput);
    await user.type(customerInput, 'Cliente Beta');
    await user.click(await screen.findByText('Cliente Beta (5552222222)'));

    expect(await screen.findByText('Consultando monedero de Cliente Beta…')).toBeInTheDocument();
    expect(queryWalletBalance('45')).not.toBeInTheDocument();
    await act(async () => resolveSecond(walletSummary({ spendable_balance: '8.00' })));
    expect(await screen.findByLabelText('Monto a canjear del monedero')).toHaveValue('');
    expect(queryWalletBalance('8')).toBeInTheDocument();
  });

  it('clears wallet data across actor-session and license changes', async () => {
    const user = userEvent.setup();
    const customer = { id: 'wallet-context-customer', name: 'Cliente contexto', phone: '5559990000' };
    mocks.activeOrder = walletOrder(walletItem('wallet-context-product', 100));
    let resolveSession;
    let resolveLicense;
    const sessionRequest = new Promise((resolve) => { resolveSession = resolve; });
    const licenseRequest = new Promise((resolve) => { resolveLicense = resolve; });
    let requestIndex = 0;
    mocks.loadData.mockResolvedValue([customer]);
    mocks.getLoyaltyCustomerSummary.mockImplementation(() => {
      requestIndex += 1;
      if (requestIndex === 1) return Promise.resolve(walletSummary({ spendable_balance: '45.00' }));
      return requestIndex === 2 ? sessionRequest : licenseRequest;
    });
    const view = render(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={vi.fn()} total={100} />);
    await user.type(screen.getByLabelText('Asignar a Cliente (Opcional):'), 'Cliente contexto');
    await user.click(await screen.findByText('Cliente contexto (5559990000)'));
    await user.click(screen.getByRole('button', { name: 'Mixto' }));
    await screen.findByLabelText('Monto a canjear del monedero');
    expect(queryWalletBalance('45')).toBeInTheDocument();

    mocks.actorSnapshot = { ...mocks.actorSnapshot, sessionId: 'session-2', generation: 2 };
    view.rerender(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={vi.fn()} total={100} />);
    expect(await screen.findByText('Consultando monedero de Cliente contexto…')).toBeInTheDocument();
    expect(queryWalletBalance('45')).not.toBeInTheDocument();
    await act(async () => resolveSession(walletSummary({ spendable_balance: '20.00' })));
    await waitFor(() => expect(queryWalletBalance('20')).toBeInTheDocument());

    mocks.licenseDetails = { ...mocks.licenseDetails, license_id: 'license-id-2', license_key: 'license-2' };
    view.rerender(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={vi.fn()} total={100} />);
    expect(await screen.findByText('Consultando monedero de Cliente contexto…')).toBeInTheDocument();
    expect(queryWalletBalance('20')).not.toBeInTheDocument();
    await act(async () => resolveLicense(walletSummary({ spendable_balance: '8.00' })));
    await waitFor(() => expect(queryWalletBalance('8')).toBeInTheDocument());
    expect(mocks.getLoyaltyCustomerSummary).toHaveBeenNthCalledWith(3, expect.objectContaining({ licenseKey: 'license-2' }));
  });
});

describe('LOY-CREDIT-UX-01 Fiado loyalty exclusion notice', () => {
  const CONDITIONAL_TEXT = 'Si utilizas el monedero, las ventas fiadas no acumulan puntos.';
  const DEFINITIVE_TEXT = 'Esta venta no acumula puntos del monedero.';

  const setupPharmacyProCloud = (overrides = {}) => {
    mocks.useRealCloudCashierCheck = true;
    mocks.licenseDetails = {
      valid: true,
      plan_code: 'pro_monthly',
      license_key: 'license-farmacia',
      license_id: 'license-id-farmacia',
      features: {
        cloud_pos_sync: true,
        cloud_sales_sync_base: true,
        cloud_cash_sync: true,
        cloud_sales_cashier: true
      },
      ...overrides.licenseDetails
    };
    mocks.companyProfile = overrides.companyProfile ?? { business_type: ['farmacia'] };
    mocks.appStatus = overrides.appStatus ?? 'ready';
    mocks.licenseStatus = overrides.licenseStatus ?? 'active';
    mocks.tenantReadiness = overrides.tenantReadiness ?? {
      ready: true,
      runtime: { opaqueId: 'tenant-1', databaseName: 'tenant-1', generation: 1 }
    };
    mocks.actorSnapshot = {
      status: 'granted',
      actorKey: 'staff:cashier-1',
      actorId: 'cashier-1',
      actorType: 'staff',
      sessionId: 'session-1',
      generation: 1,
      permissions: ['pos'],
      tenant: { opaqueId: 'tenant-1', databaseName: 'tenant-1' },
      ...overrides.actorSnapshot
    };
  };

  it('reacts to Fiado, partial payment, full payment, and method changes without extra RPC calls', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn().mockResolvedValue({ success: true });
    const onClose = vi.fn();
    setupPharmacyProCloud();
    mocks.loadData.mockResolvedValue([
      { id: 'cust-farm', name: 'Cliente farmacia', phone: '5554443333', creditLimit: 500, debt: 0 }
    ]);

    render(<PaymentModal show allowMixed onClose={onClose} onConfirm={onConfirm} total={100} />);

    // Default Efectivo: no notice.
    expect(screen.queryByText(/acumula puntos/)).not.toBeInTheDocument();

    await user.type(screen.getByLabelText('Asignar a Cliente (Opcional):'), 'Cliente farmacia');
    await user.click(await screen.findByText('Cliente farmacia (5554443333)'));
    await user.click(screen.getByRole('button', { name: 'Fiado' }));

    const note = screen.getByText(CONDITIONAL_TEXT);
    const noteContainer = note.closest('[role="note"]');
    expect(noteContainer).toBeInTheDocument();
    expect(noteContainer).toHaveClass('ui-alert--info');
    expect(screen.getByText('$100.00').closest('#payment-change').nextElementSibling).toBe(noteContainer);
    expect(mocks.getLoyaltyCustomerSummary).not.toHaveBeenCalled();

    // Partial initial payment preserves positive balance and keeps notice visible.
    const amountInput = screen.getByLabelText('Abono (Opcional):');
    await user.type(amountInput, '40');
    expect(screen.getByText('$60.00')).toBeInTheDocument();
    expect(screen.getByText(CONDITIONAL_TEXT)).toBeInTheDocument();

    // Full payment converts Fiado to cash/paid sale (saldoPendiente === 0) and hides notice.
    await user.clear(amountInput);
    await user.type(amountInput, '100');
    expect(screen.getByText('$0.00')).toBeInTheDocument();
    expect(screen.queryByText(/acumula puntos/)).not.toBeInTheDocument();
    expect(screen.getByText('Pago completo: no genera deuda nueva.')).toBeInTheDocument();

    // Returning to partial balance restores notice.
    await user.clear(amountInput);
    await user.type(amountInput, '25');
    expect(screen.getByText(CONDITIONAL_TEXT)).toBeInTheDocument();

    // Switching to other methods hides notice while preserving selected customer.
    for (const method of ['Efectivo', 'Tarjeta', 'Transferencia']) {
      await user.click(screen.getByRole('button', { name: method }));
      expect(screen.queryByText(/acumula puntos/)).not.toBeInTheDocument();
      expect(screen.getByLabelText('Asignar a Cliente (Opcional):')).toHaveValue('Cliente farmacia - 5554443333');
    }

    // Returning to Fiado restores notice.
    await user.click(screen.getByRole('button', { name: 'Fiado' }));
    expect(screen.getByText(CONDITIONAL_TEXT)).toBeInTheDocument();
    expect(mocks.getLoyaltyCustomerSummary).not.toHaveBeenCalled();

    // Closing without confirming performs no financial write.
    await user.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('uses already-loaded program status from Mixto and clears it when customer, actor, or license changes', async () => {
    const user = userEvent.setup();
    const customerA = { id: 'cust-a', name: 'Cliente Alfa', phone: '5551111111', creditLimit: 500, debt: 0 };
    const customerB = { id: 'cust-b', name: 'Cliente Beta', phone: '5552222222', creditLimit: 500, debt: 0 };
    setupPharmacyProCloud();
    mocks.activeOrder = walletOrder(walletItem('prod-farm', 100));
    mocks.loadData.mockResolvedValue([customerA, customerB]);
    mocks.getLoyaltyCustomerSummary.mockResolvedValue(walletSummary({ program_status: 'active', available: true }));

    const view = render(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={vi.fn()} total={100} />);
    const customerInput = screen.getByLabelText('Asignar a Cliente (Opcional):');
    await user.type(customerInput, 'Cliente Alfa');
    await user.click(await screen.findByText('Cliente Alfa (5551111111)'));

    // Visit Mixto so the existing summary lookup resolves active status.
    await user.click(screen.getByRole('button', { name: 'Mixto' }));
    await screen.findByLabelText('Monto a canjear del monedero');
    const callsAfterMixed = mocks.getLoyaltyCustomerSummary.mock.calls.length;

    // Switching to Fiado for the same customer uses the known active status with no extra RPC.
    await user.click(screen.getByRole('button', { name: 'Fiado' }));
    expect(screen.getByText(DEFINITIVE_TEXT)).toBeInTheDocument();
    expect(mocks.getLoyaltyCustomerSummary).toHaveBeenCalledTimes(callsAfterMixed);

    // Switching customer does not reuse previous customer context; falls back to conditional copy.
    await user.clear(customerInput);
    await user.type(customerInput, 'Cliente Beta');
    await user.click(await screen.findByText('Cliente Beta (5552222222)'));
    expect(screen.queryByText(DEFINITIVE_TEXT)).not.toBeInTheDocument();
    expect(screen.getByText(CONDITIONAL_TEXT)).toBeInTheDocument();

    // Known disabled program (draft) hides the notice in Fiado.
    mocks.getLoyaltyCustomerSummary.mockResolvedValueOnce({
      success: true, available: false, program_status: 'draft', can_redeem: false, spendable_balance: '0', entries: []
    });
    await user.click(screen.getByRole('button', { name: 'Mixto' }));
    await screen.findByText(/Estado: Borrador/);
    await user.click(screen.getByRole('button', { name: 'Fiado' }));
    expect(screen.queryByText(/acumula puntos/)).not.toBeInTheDocument();

    // Switching actor session resets known disabled state to unknown conditional state.
    mocks.actorSnapshot = { ...mocks.actorSnapshot, sessionId: 'session-2', generation: 2 };
    view.rerender(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={vi.fn()} total={100} />);
    expect(screen.getByText(CONDITIONAL_TEXT)).toBeInTheDocument();
    expect(screen.queryByText(DEFINITIVE_TEXT)).not.toBeInTheDocument();

    // Switching license resets context as well.
    mocks.licenseDetails = { ...mocks.licenseDetails, license_id: 'license-id-2', license_key: 'license-2' };
    view.rerender(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={vi.fn()} total={100} />);
    expect(screen.getByText(CONDITIONAL_TEXT)).toBeInTheDocument();
  });

  it.each([
    ['Free Local', { licenseDetails: { plan_code: 'free', features: {} } }],
    ['non-pharmacy business', { companyProfile: { business_type: ['abarrotes'] } }],
    ['missing cloud sales cashier capability', { licenseDetails: { plan_code: 'pro_monthly', license_key: 'lic-1', valid: true, features: { cloud_pos_sync: true } } }],
    ['unready app session', { appStatus: 'loading' }],
    ['staff without pos permission', { actorSnapshot: { permissions: [] } }]
  ])('hides the Fiado loyalty exclusion notice for %s', async (_label, overrides) => {
    const user = userEvent.setup();
    setupPharmacyProCloud(overrides);
    mocks.loadData.mockResolvedValue([]);

    render(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={vi.fn()} total={100} />);
    await user.click(screen.getByRole('button', { name: 'Fiado' }));

    expect(screen.queryByText(/acumula puntos|monedero/i)).not.toBeInTheDocument();
    expect(mocks.getLoyaltyCustomerSummary).not.toHaveBeenCalled();
  });

  it('hides the Fiado loyalty exclusion notice for non-ordinary ecommerce and layaway orders', async () => {
    const user = userEvent.setup();
    setupPharmacyProCloud();
    mocks.activeOrder = { id: 'eco-1', origin: 'ecommerce', ecommerceOrderId: 'eco-order-1', items: [], total: 100 };
    mocks.loadData.mockResolvedValue([]);

    const view = render(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={vi.fn()} total={100} />);
    await user.click(screen.getByRole('button', { name: 'Fiado' }));
    expect(screen.queryByText(/acumula puntos/)).not.toBeInTheDocument();

    mocks.activeOrder = { id: 'lay-1', layawayId: 'layaway-1', items: [], total: 100 };
    view.rerender(<PaymentModal show allowMixed onClose={vi.fn()} onConfirm={vi.fn()} total={100} />);
    expect(screen.queryByText(/acumula puntos/)).not.toBeInTheDocument();
    expect(mocks.getLoyaltyCustomerSummary).not.toHaveBeenCalled();
  });
});
