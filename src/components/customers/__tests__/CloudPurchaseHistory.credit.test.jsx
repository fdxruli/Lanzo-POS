// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  summary: null,
  loyaltySummary: null,
  getLoyaltyCustomerSummary: vi.fn(),
  getSalesFinalHistory: vi.fn(),
  licenseDetails: { license_id: 'license-1', license_key: 'LANZO-QA-PRO' },
  actor: {
    status: 'granted', actorKey: 'admin:qa', actorId: 'admin-1', actorType: 'admin',
    sessionId: 'session-1', generation: 1, permissions: ['reports'],
    tenant: { opaqueId: 'tenant-1', databaseName: 'tenant-1' }
  }
}));

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: (selector) => selector({
    licenseDetails: mocks.licenseDetails,
    companyProfile: { id: 'business-1' }
  })
}));
vi.mock('../../../services/auth/actorRuntimeController', () => ({
  ACTOR_RUNTIME_STATUS: { GRANTED: 'granted' },
  actorRuntimeController: {
    getState: () => ({ status: 'granted', generation: 1 }),
    capture: () => ({ assertCurrent: vi.fn() }),
    subscribe: () => () => {},
    lock: vi.fn()
  }
}));
vi.mock('../../../services/auth/useActorRuntimeSnapshot', () => ({
  useActorRuntimeSnapshot: () => mocks.actor
}));
vi.mock('../../../services/customerCredit/customerCreditRepository', () => ({
  customerCreditRepository: { getCustomerCreditSummary: async () => mocks.summary }
}));
vi.mock('../../../services/salesCloud/loyaltyWalletRepository', () => ({
  getLoyaltyCustomerSummary: (...args) => mocks.getLoyaltyCustomerSummary(...args)
}));
vi.mock('../../../services/reports/reportsRepository', () => ({
  reportsRepository: {
    getSalesFinalHistory: async ({ customerId, scope, dateFrom, dateTo, limit, offset }) => {
      mocks.getSalesFinalHistory({ customerId, scope });
      const sale = {
        id: 'sal_mxr96qww_be33f57c', saleId: 'sal_mxr96qww_be33f57c',
        posFolio: 'FM-01-000076', customerId, total: '12.00', paymentMethod: 'credit',
        paymentStatus: 'credit_pending', amountPaid: '0.00', timestamp: '2026-12-01T10:00:00.000Z', items: []
      };
      return {
        success: true,
        rows: [sale],
        raw: {
          success: true, scope, date_range: { date_from: dateFrom, date_to: dateTo },
          offset, limit, total_count: 1, has_more: false,
          rows: [{ ...sale, customer_id: customerId }]
        }
      };
    }
  }
}));

import CloudPurchaseHistory from '../CloudPurchaseHistory';
import CustomerLoyaltySection from '../CustomerLoyaltySection';

const creditSummary = (overrides = {}) => ({
  success: true,
  customer: { debt: '6.00' },
  sale_allocation_version: 1,
  sale_balances_authoritative: true,
  sale_allocation_status: 'reconciled',
  ledger_reconciliation_complete: true,
  credit_sales: [{
    id: 'sal_mxr96qww_be33f57c', pos_folio: 'FM-01-000076', total: '12.00',
    amount_paid: '0.00', original_balance_due: '12.00', assigned_payments_total: '6.00',
    current_balance_due: '6.00', credit_allocation_status: 'reconciled'
  }],
  ledger_entries: [{
    id: 'ledger-335991', type: 'PAYMENT', sale_id: null, amount: '-6.00',
    allocation_payload: [{ sale_id: 'sal_mxr96qww_be33f57c', amount_applied: '6.00' }],
    created_at: '2026-12-02T10:00:00.000Z'
  }],
  ...overrides
});

const renderHistory = (customer = { id: 'customer-muse', name: 'Farmacia Muse QA' }) => render(<CloudPurchaseHistory
  show customer={customer} onClose={vi.fn()} titleId="history-title" />);

afterEach(cleanup);
beforeEach(() => {
  mocks.licenseDetails = { license_id: 'license-1', license_key: 'LANZO-QA-PRO' };
  mocks.actor = {
    status: 'granted', actorKey: 'admin:qa', actorId: 'admin-1', actorType: 'admin',
    sessionId: 'session-1', generation: 1, permissions: ['reports'],
    tenant: { opaqueId: 'tenant-1', databaseName: 'tenant-1' }
  };
  mocks.summary = creditSummary();
  mocks.loyaltySummary = {
    success: true,
    available: true,
    program_status: 'active',
    unit_code: 'MXN',
    spendable_balance: '12.50',
    deficit_balance: '0.00',
    next_expiry_at: '2027-01-18T12:00:00.000Z',
    entries: [{
      event_type: 'earn', amount: '5.00', created_at: '2026-12-01T10:00:00.000Z',
      expires_at: '2027-01-18T12:00:00.000Z', source_sale_id: 'sal_mxr96qww_be33f57c'
    }]
  };
  mocks.getSalesFinalHistory.mockClear();
  mocks.getLoyaltyCustomerSummary.mockReset();
  mocks.getLoyaltyCustomerSummary.mockImplementation(async () => mocks.loyaltySummary);
});

describe('Cloud purchase credit balances', () => {
  it('shows the reconciled partial balance and resolves ledger allocations to the sale folio', async () => {
    renderHistory();
    const saleButton = await screen.findByRole('button', { name: /FM-01-000076/ });
    expect(saleButton).toHaveTextContent('Pago parcial');
    expect(saleButton).toHaveTextContent('$6.00');
    expect(saleButton).not.toHaveTextContent('$12.00');
    expect(screen.getByText('Abono')).toBeInTheDocument();
    expect(screen.getByText(/Asociado a FM-01-000076 · \$6\.00/)).toBeInTheDocument();
    expect(screen.queryByText('PAYMENT')).not.toBeInTheDocument();

    fireEvent.click(saleButton);
    expect(await screen.findByText('Abonos posteriores asignados:')).toBeInTheDocument();
    expect(screen.getByText('Total original:')).toBeInTheDocument();
    expect(screen.getByText('Fiado original:')).toBeInTheDocument();
    expect(screen.getByText('Saldo vigente:')).toBeInTheDocument();
  });

  it('shows a fully paid credit sale as liquidated at a zero current balance', async () => {
    mocks.summary = creditSummary({
      customer: { debt: '0.00' },
      credit_sales: [{
        id: 'sal_mxr96qww_be33f57c', pos_folio: 'FM-01-000076', total: '12.00',
        amount_paid: '0.00', original_balance_due: '12.00', assigned_payments_total: '12.00',
        current_balance_due: '0.00', credit_allocation_status: 'reconciled'
      }],
      ledger_entries: [{
        id: 'ledger-paid', type: 'PAYMENT', sale_id: null, amount: '-12.00',
        allocation_payload: [{ sale_id: 'sal_mxr96qww_be33f57c', amount_applied: '12.00' }]
      }]
    });
    renderHistory();

    const saleButton = await screen.findByRole('button', { name: /FM-01-000076/ });
    expect(saleButton).toHaveTextContent('Liquidada');
    expect(saleButton).toHaveTextContent('$0.00');
    expect(saleButton).not.toHaveTextContent('Pago pendiente');
  });

  it('shows every sale allocation when one payment is distributed across notes', async () => {
    mocks.summary = creditSummary({
      customer: { debt: '14.00' },
      credit_sales: [
        {
          id: 'sal_mxr96qww_be33f57c', pos_folio: 'FM-01-000076', total: '12.00',
          amount_paid: '0.00', original_balance_due: '12.00', assigned_payments_total: '4.00',
          current_balance_due: '8.00', credit_allocation_status: 'reconciled'
        },
        {
          id: 'sale-second', pos_folio: 'FM-01-000077', total: '8.00',
          amount_paid: '0.00', original_balance_due: '8.00', assigned_payments_total: '2.00',
          current_balance_due: '6.00', credit_allocation_status: 'reconciled'
        }
      ],
      ledger_entries: [{
        id: 'ledger-split', type: 'PAYMENT', sale_id: null, amount: '-6.00',
        allocation_payload: [
          { sale_id: 'sal_mxr96qww_be33f57c', amount_applied: '4.00' },
          { sale_id: 'sale-second', amount_applied: '2.00' }
        ]
      }]
    });
    renderHistory();

    expect(await screen.findByText(/Asociado a FM-01-000076 · \$4\.00/)).toBeInTheDocument();
    expect(screen.getByText(/Asociado a FM-01-000077 · \$2\.00/)).toBeInTheDocument();
  });

  it('does not present an unallocated or incomplete note as a numeric pending balance', async () => {
    mocks.summary = creditSummary({
      sale_allocation_status: 'historical_unallocated',
      credit_sales: [{
        id: 'sal_mxr96qww_be33f57c', pos_folio: 'FM-01-000076', amount_paid: '0.00',
        original_balance_due: '12.00', assigned_payments_total: '6.00', current_balance_due: null,
        credit_allocation_status: 'historical_unallocated'
      }]
    });
    renderHistory();
    const saleButton = await screen.findByRole('button', { name: /FM-01-000076/ });
    expect(saleButton).toHaveTextContent('Conciliación histórica insuficiente');
    expect(saleButton).not.toHaveTextContent('Pago pendiente');
    expect(saleButton).not.toHaveTextContent('$12.00');
    fireEvent.click(saleButton);
    expect(await screen.findByText('Saldo vigente:')).toBeInTheDocument();
    expect(screen.getAllByText('Conciliación histórica insuficiente').length).toBeGreaterThan(0);
  });

  it('leaves the balance unavailable when the credit summary query fails', async () => {
    mocks.summary = { success: false };
    renderHistory();
    const saleButton = await screen.findByRole('button', { name: /FM-01-000076/ });
    expect(saleButton).toHaveTextContent('Resumen no disponible');
    expect(saleButton).not.toHaveTextContent('$12.00');
  });

  it('shows the server wallet summary and recent ledger movements without mixing them with credit', async () => {
    renderHistory();

    expect(await screen.findByText(/Estado del programa:/)).toHaveTextContent('Activo');
    expect(screen.getByText(/Saldo disponible:/)).toHaveTextContent('$12.50 MXN');
    expect(screen.getByText(/Déficit:/)).toHaveTextContent('$0.00 MXN');
    expect(screen.getByText(/Próximo vencimiento:/)).toBeInTheDocument();
    expect(screen.getByText('Movimientos recientes (hasta 50)')).toBeInTheDocument();
    expect(screen.getByText('Acumulación')).toBeInTheDocument();
    expect(screen.getByText(/Venta: FM-01-000076/)).toBeInTheDocument();
    expect(mocks.getLoyaltyCustomerSummary).toHaveBeenCalledWith(expect.objectContaining({
      licenseKey: 'LANZO-QA-PRO', customerId: 'customer-muse'
    }));
  });

  it('distinguishes monetary movement direction from the separate deficit and expiry concepts', async () => {
    const events = [
      ['earn', '0.24', 'Acumulación', '+$0.24 MXN'],
      ['redeem', '3.00', 'Canje', '-$3.00 MXN'],
      ['expiry', '1.00', 'Vencimiento', '-$1.00 MXN'],
      ['issuance_reversal', '2.00', 'Cancelación de recompensa', '-$2.00 MXN'],
      ['redemption_restitution', '3.00', 'Restitución de canje', '+$3.00 MXN'],
      ['deficit', '2.00', 'Déficit por cancelación', '$2.00 MXN', 'Aumenta el déficit'],
      ['deficit_recovery', '1.00', 'Recuperación de déficit', '$1.00 MXN', 'Reduce el déficit'],
      ['deficit_reversal', '0.50', 'Reversión de déficit', '$0.50 MXN', 'Aumenta el déficit'],
      ['restitution_expired', '0.75', 'Restitución vencida', '$0.75 MXN', 'No se acredita al saldo'],
      ['unexpected', '1.50', 'Movimiento de monedero', '$1.50 MXN']
    ];
    mocks.loyaltySummary.entries = events.map(([event_type, amount]) => ({
      event_type, amount, source_sale_id: 'sal_mxr96qww_be33f57c',
      created_at: '2026-12-01T10:00:00.000Z'
    }));
    renderHistory();
    const region = await screen.findByRole('region', { name: 'Movimientos recientes del monedero' });
    for (const [, , label, amount, explanation] of events) {
      const row = within(region).getByText(label, { exact: true }).closest('article');
      expect(within(row).getByText(amount, { exact: true })).toBeInTheDocument();
      if (explanation) expect(within(row).getByText(explanation)).toBeInTheDocument();
    }
    expect(screen.getByText(/no representan el cambio neto del saldo disponible/i)).toBeInTheDocument();
    expect(screen.getByText(/Saldo disponible:/)).toHaveTextContent('$12.50 MXN');
    expect(mocks.getLoyaltyCustomerSummary).toHaveBeenCalledTimes(1);
  });

  it('does not expose sale identifiers or expand report access for POS-only staff', async () => {
    mocks.actor = { ...mocks.actor, actorType: 'staff', actorId: 'staff-1',
      actorKey: 'staff:qa', permissions: ['pos'] };
    mocks.summary = creditSummary({ credit_sales: [], ledger_entries: [] });
    renderHistory();
    const region = await screen.findByRole('region', { name: 'Movimientos recientes del monedero' });
    expect(within(region).getByText('Folio no disponible en esta vista')).toBeInTheDocument();
    expect(region).not.toHaveTextContent('sal_mxr96qww_be33f57c');
    expect(region).not.toHaveTextContent('FM-01-000076');
    expect(mocks.getSalesFinalHistory).not.toHaveBeenCalled();
    expect(mocks.getLoyaltyCustomerSummary).toHaveBeenCalledTimes(1);
  });

  it('does not confuse an internal ID with a folio or a malformed amount with a signed movement', async () => {
    mocks.loyaltySummary.entries = [
      { event_type: 'redeem', amount: null, source_sale_id: 'raw-sale-id' },
      { event_type: 'earn', amount: '-9', source_sale_id: 'raw-sale-id' }
    ];
    render(<CustomerLoyaltySection
      customer={{ id: 'customer-muse' }} licenseKey="LANZO-QA-PRO"
      actor={mocks.actor} context="context" canRead
      sales={[{ id: 'raw-sale-id' }]}
    />);
    const region = await screen.findByRole('region', { name: 'Movimientos recientes del monedero' });
    expect(within(region).getAllByText('Folio no disponible en esta vista')).toHaveLength(2);
    expect(within(region).getAllByText('Importe no disponible')).toHaveLength(2);
    expect(region).not.toHaveTextContent('raw-sale-id');
    expect(region).not.toHaveTextContent('$9.00');
  });

  it('reconciles credit and report projections of the same canonical sale, preferring its operational folio', async () => {
    mocks.summary = creditSummary({ credit_sales: [{
      ...mocks.summary.credit_sales[0], pos_folio: null, folio: 'V-000076'
    }] });
    renderHistory();
    const region = await screen.findByRole('region', { name: 'Movimientos recientes del monedero' });
    expect(await within(region).findByText('Venta: FM-01-000076')).toBeInTheDocument();
    expect(region).not.toHaveTextContent('Venta: V-000076');
  });

  it('prefers the recognized legacy operational-shaped folio on the same canonical identity', async () => {
    mocks.loyaltySummary.entries = [{ event_type: 'earn', amount: '1', source_sale_id: 'canonical-sale' }];
    render(<CustomerLoyaltySection customer={{ id: 'customer-muse' }} licenseKey="LANZO-QA-PRO"
      actor={mocks.actor} context="context" canRead sales={[
        { id: 'canonical-sale', folio: 'V-000020' },
        { id: 'canonical-sale', folio: 'FM-01-000020' }
      ]} />);
    const region = await screen.findByRole('region', { name: 'Movimientos recientes del monedero' });
    expect(within(region).getByText('Venta: FM-01-000020')).toBeInTheDocument();
  });

  it('uses the canonical cloud identity even when the report has a different local display ID', async () => {
    mocks.loyaltySummary.entries = [{ event_type: 'earn', amount: '1', source_sale_id: 'canonical-sale' }];
    render(<CustomerLoyaltySection customer={{ id: 'customer-muse' }} licenseKey="LANZO-QA-PRO"
      actor={mocks.actor} context="context" canRead sales={[
        { id: 'canonical-sale', folio: 'V-000020' },
        { id: 'local-sale', localSaleId: 'local-sale', cloudSaleId: 'canonical-sale', cloud_sale_id: 'canonical-sale', posFolio: 'ÑÁ-AB12-000020' }
      ]} />);
    const region = await screen.findByRole('region', { name: 'Movimientos recientes del monedero' });
    expect(within(region).getByText('Venta: ÑÁ-AB12-000020')).toBeInTheDocument();
  });

  it.each([
    ['a colliding alias on a different canonical sale', [
      { id: 'canonical-sale', folio: 'V-000020' },
      { id: 'different-sale', localSaleId: 'canonical-sale' }
    ]],
    ['contradictory canonical aliases in one report row', [
      { id: 'canonical-sale', cloudSaleId: 'canonical-sale', cloud_sale_id: 'different-sale', folio: 'V-000020' }
    ]],
    ['a contradictory saleId on a canonical row', [
      { id: 'canonical-sale', saleId: 'different-sale', folio: 'V-000020' }
    ]],
    ['a raw local_id colliding with another canonical row', [
      { id: 'canonical-sale', folio: 'V-000020' },
      { id: 'different-sale', local_id: 'canonical-sale' }
    ]],
    ['two different operational folios for the same canonical sale', [
      { id: 'canonical-sale', posFolio: 'FM-01-000020' },
      { id: 'canonical-sale', pos_folio: 'FM-01-000021' }
    ]],
    ['a matching local alias without the canonical sale', [
      { id: 'different-sale', localSaleId: 'canonical-sale', folio: 'V-000021' }
    ]]
  ])('withholds the folio for %s', async (_, sales) => {
    mocks.loyaltySummary.entries = [{ event_type: 'earn', amount: '1', source_sale_id: 'canonical-sale' }];
    render(<CustomerLoyaltySection customer={{ id: 'customer-muse' }} licenseKey="LANZO-QA-PRO"
      actor={mocks.actor} context="context" canRead sales={sales} />);
    const region = await screen.findByRole('region', { name: 'Movimientos recientes del monedero' });
    expect(within(region).getByText('Folio no disponible en esta vista')).toBeInTheDocument();
    expect(region).not.toHaveTextContent('Venta:');
  });

  it.each([
    '11111111-1111-4111-8111-111111111111',
    '018f46aa-ae03-7b53-8f31-73edeeaad695',
    'sal_mxr96qww_be33f57c', 'sale_internal', 'raw-unknown-reference', 'ledger-335991'
  ])('never presents a technical or unrecognized folio: %s', async (folio) => {
    mocks.loyaltySummary.entries = [{ event_type: 'earn', amount: '1', source_sale_id: 'canonical-sale' }];
    render(<CustomerLoyaltySection customer={{ id: 'customer-muse' }} licenseKey="LANZO-QA-PRO"
      actor={mocks.actor} context="context" canRead sales={[{ id: 'canonical-sale', folio }]} />);
    const region = await screen.findByRole('region', { name: 'Movimientos recientes del monedero' });
    expect(within(region).getByText('Folio no disponible en esta vista')).toBeInTheDocument();
    expect(region).not.toHaveTextContent(folio);
  });

  it('uses an already-authorized credit folio for staff without Reports', async () => {
    mocks.actor = { ...mocks.actor, actorType: 'staff', actorId: 'staff-1',
      actorKey: 'staff:qa', permissions: ['pos', 'customers'] };
    renderHistory();
    const region = await screen.findByRole('region', { name: 'Movimientos recientes del monedero' });
    expect(within(region).getByText('Venta: FM-01-000076')).toBeInTheDocument();
    expect(mocks.getSalesFinalHistory).not.toHaveBeenCalled();
    expect(mocks.getLoyaltyCustomerSummary).toHaveBeenCalledTimes(1);
  });

  it('preserves staff own-report scope and does not query other sales for missing folios', async () => {
    mocks.actor = { ...mocks.actor, actorType: 'staff', actorId: 'staff-1',
      actorKey: 'staff:qa', permissions: ['pos', 'customers', 'reports'] };
    mocks.summary = creditSummary({ credit_sales: [], ledger_entries: [] });
    mocks.loyaltySummary.entries.push({ event_type: 'redeem', amount: '3', source_sale_id: 'other-sale' });
    renderHistory();
    const region = await screen.findByRole('region', { name: 'Movimientos recientes del monedero' });
    expect(await within(region).findByText('Venta: FM-01-000076')).toBeInTheDocument();
    expect(within(region).getByText('Folio no disponible en esta vista')).toBeInTheDocument();
    expect(mocks.getSalesFinalHistory).toHaveBeenCalledExactlyOnceWith({ customerId: 'customer-muse', scope: 'mine' });
    expect(mocks.getLoyaltyCustomerSummary).toHaveBeenCalledTimes(1);
  });

  it('shows a zero balance, draft state, and empty movement message from the server', async () => {
    mocks.loyaltySummary = {
      success: true, available: false, program_status: 'draft', unit_code: 'MXN',
      spendable_balance: '0.00', deficit_balance: '0.00', entries: []
    };
    renderHistory();

    expect(await screen.findByText(/Estado del programa:/)).toHaveTextContent('Borrador');
    expect(screen.getByText(/No disponible para canje/)).toBeInTheDocument();
    expect(screen.getByText(/Saldo disponible:/)).toHaveTextContent('$0.00 MXN');
    expect(screen.getByText(/Sin movimientos de monedero/)).toBeInTheDocument();
  });

  it('shows a suspended program and server deficit as separate wallet information', async () => {
    mocks.loyaltySummary = {
      success: true, available: true, program_status: 'suspended', unit_code: 'MXN',
      spendable_balance: '0.00', deficit_balance: '3.25', entries: [{
        event_type: 'deficit', amount: '3.25', created_at: '2026-12-02T10:00:00.000Z', source_sale_id: null
      }]
    };
    renderHistory();

    expect(await screen.findByText(/Estado del programa:/)).toHaveTextContent('Suspendido');
    expect(screen.getByText(/Déficit:/)).toHaveTextContent('$3.25 MXN');
    expect(screen.getByText('Déficit por cancelación')).toBeInTheDocument();
  });

  it('lets the operator recover a wallet query after a network failure', async () => {
    const user = userEvent.setup();
    mocks.getLoyaltyCustomerSummary
      .mockRejectedValueOnce(new Error('Network unavailable'))
      .mockImplementationOnce(async () => mocks.loyaltySummary);
    renderHistory();

    expect(await screen.findByRole('alert')).toHaveTextContent('No se pudo consultar el monedero');
    await user.click(screen.getByRole('button', { name: 'Reintentar consulta del monedero' }));
    expect(await screen.findByText('Movimientos recientes (hasta 50)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /FM-01-000076/ })).toBeInTheDocument();
  });

  it('discards a pending wallet response after the customer and license context change', async () => {
    let resolveFirst;
    let resolveSecond;
    const firstRequest = new Promise((resolve) => { resolveFirst = resolve; });
    const secondRequest = new Promise((resolve) => { resolveSecond = resolve; });
    mocks.getLoyaltyCustomerSummary.mockImplementation(({ customerId }) => (
      customerId === 'customer-first' ? firstRequest : secondRequest
    ));
    const view = renderHistory({ id: 'customer-first', name: 'Cliente uno' });
    await screen.findByText('Consultando monedero de Cliente uno…');

    mocks.licenseDetails = { license_id: 'license-2', license_key: 'LANZO-QA-OTHER' };
    view.rerender(<CloudPurchaseHistory
      show customer={{ id: 'customer-second', name: 'Cliente dos' }} onClose={vi.fn()} titleId="history-title" />);
    await screen.findByText('Consultando monedero de Cliente dos…');
    expect(mocks.getLoyaltyCustomerSummary).toHaveBeenCalledWith(expect.objectContaining({
      licenseKey: 'LANZO-QA-OTHER', customerId: 'customer-second'
    }));

    await act(async () => resolveFirst({
      success: true, available: true, program_status: 'active', spendable_balance: '999.00',
      deficit_balance: '0.00', entries: []
    }));
    expect(screen.queryByText(/\$999\.00 MXN/)).not.toBeInTheDocument();
    await act(async () => resolveSecond({
      success: true, available: true, program_status: 'active', spendable_balance: '2.00',
      deficit_balance: '0.00', entries: []
    }));
    expect(await screen.findByText(/Saldo disponible:/)).toHaveTextContent('$2.00 MXN');
    expect(screen.queryByText(/\$999\.00 MXN/)).not.toBeInTheDocument();
  });
});
