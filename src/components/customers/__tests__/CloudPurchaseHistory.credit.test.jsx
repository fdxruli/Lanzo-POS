// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ summary: null }));

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: (selector) => selector({
    licenseDetails: { license_id: 'license-1', license_key: 'LANZO-QA-PRO' },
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
  useActorRuntimeSnapshot: () => ({
    status: 'granted', actorKey: 'admin:qa', actorId: 'admin-1', actorType: 'admin',
    sessionId: 'session-1', generation: 1, permissions: ['reports'],
    tenant: { opaqueId: 'tenant-1', databaseName: 'tenant-1' }
  })
}));
vi.mock('../../../services/auth/salesPermissionPolicy', () => ({
  canReadSalesReports: () => true,
  getSalesFinalHistoryScope: () => 'license'
}));
vi.mock('../../../services/customerCredit/customerCreditRepository', () => ({
  customerCreditRepository: { getCustomerCreditSummary: async () => mocks.summary }
}));
vi.mock('../../../services/reports/reportsRepository', () => ({
  reportsRepository: {
    getSalesFinalHistory: async ({ customerId, scope, dateFrom, dateTo, limit, offset }) => {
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

const renderHistory = () => render(<CloudPurchaseHistory
  show customer={{ id: 'customer-muse', name: 'Farmacia Muse QA' }} onClose={vi.fn()} titleId="history-title" />);

afterEach(cleanup);
beforeEach(() => { mocks.summary = creditSummary(); });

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
    expect(saleButton).toHaveTextContent('Sin conciliar por nota');
    expect(saleButton).not.toHaveTextContent('Pago pendiente');
    expect(saleButton).not.toHaveTextContent('$12.00');
    fireEvent.click(saleButton);
    expect(await screen.findByText('Saldo vigente:')).toBeInTheDocument();
    expect(screen.getAllByText('Sin conciliar por nota').length).toBeGreaterThan(0);
  });

  it('leaves the balance unavailable when the credit summary query fails', async () => {
    mocks.summary = { success: false };
    renderHistory();
    const saleButton = await screen.findByRole('button', { name: /FM-01-000076/ });
    expect(saleButton).toHaveTextContent('Sin conciliar por nota');
    expect(saleButton).not.toHaveTextContent('$12.00');
  });
});
