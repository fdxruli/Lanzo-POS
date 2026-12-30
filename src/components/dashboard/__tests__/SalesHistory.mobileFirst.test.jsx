// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../services/db/sales', () => ({
  salesRepository: { getSalesByIds: vi.fn(async () => []) }
}));
vi.mock('../../../services/reports/reportSourceBadges', () => ({
  REPORT_SOURCE_MODES: { LOCAL: 'local', CLOUD_FINAL: 'cloud_final' },
  getReportSourceLabel: () => 'Local'
}));
vi.mock('../../../services/reports/salesHistoryExport', () => ({
  buildSalesHistoryCsv: vi.fn(() => ''),
  buildSalesHistoryPrintHtml: vi.fn(() => ''),
  dedupeSalesByStableId: (sales) => sales,
  formatSalesHistoryDateRange: () => 'Período consultado',
  getSaleInitialFinancialAmounts: () => ({ paidInitially: null, initialCredit: null }),
  getSalePaymentStatusCategory: () => 'paid',
  getSalePaymentStatusLabel: () => 'Pagada'
}));
vi.mock('../../../services/sales/saleReference', () => ({
  getSaleDisplayReference: (sale) => sale.folio || sale.id,
  getSaleOperationalFolio: (sale) => sale.posFolio || sale.operationalFolio || null,
  getSaleSecondaryReference: () => '',
  isEcommerceSale: () => false,
  saleMatchesReference: () => false
}));
vi.mock('../../../utils/formatCurrencyMXN', () => ({
  formatCurrencyMXN: (amount) => '$' + Number(amount || 0).toFixed(2)
}));

import SalesHistory from '../SalesHistory';

const sampleSales = [
  {
    id: 'venta-1',
    folio: 'V-184',
    timestamp: '2026-11-08T12:00:00Z',
    total: 350,
    status: 'completed',
    paymentMethod: 'Efectivo',
    items: [{ id: 'line-1', name: 'Leche', quantity: 1, cost: 20 }]
  }
];

afterEach(cleanup);

describe('Historial de ventas mobile-first', () => {
  it('muestra folio y total y conserva el detalle dentro de una fila desplegable', () => {
    const { container } = render(<SalesHistory sales={sampleSales} />);
    expect(screen.getByText('V-184')).toBeVisible();
    expect(screen.getByText('$350.00')).toBeVisible();

    const row = container.querySelector('details.sale-item');
    expect(row).not.toBeNull();
    expect(row).not.toHaveAttribute('open');
    fireEvent.click(row.querySelector('summary'));
    expect(row).toHaveAttribute('open');
    expect(screen.getByText(/1x Leche/)).toBeInTheDocument();
  });

  it('reveals operation and recorded line references only inside reconciliation details', () => {
    const { container } = render(
      <SalesHistory sales={[{
        id: 'sale-operation-003',
        folio: 'V-003',
        timestamp: '2026-06-14T10:00:00.000Z',
        status: 'closed',
        total: '240.00',
        items: [{ id: 'sale-line-003', productId: 'product-4', name: 'Producto', quantity: 2, lineTotal: '240.00' }]
      }]} />
    );
    const saleRow = container.querySelector('details.sale-item');
    fireEvent.click(saleRow.querySelector('summary'));
    const reconciliation = saleRow.querySelector('.sales-history-reconciliation-details');

    expect(reconciliation).not.toHaveAttribute('open');
    fireEvent.click(reconciliation.querySelector('summary'));
    expect(reconciliation).toHaveAttribute('open');
    expect(screen.getByText('sale-operation-003')).toBeVisible();
    expect(screen.getByText('sale-line-003')).toBeVisible();
    expect(screen.getByText(/Importe registrado: \$240\.00/)).toBeVisible();
  });

  it('does not present a product identifier as a sale-line reference', () => {
    const { container } = render(<SalesHistory sales={[{
      id: 'sale-with-product-id',
      timestamp: '2026-06-14T10:00:00.000Z',
      status: 'closed',
      total: '20.00',
      items: [{ id: 'product-1', productId: 'product-1', name: 'Producto', quantity: 1, lineTotal: '20.00' }]
    }]} />);
    const saleRow = container.querySelector('details.sale-item');
    fireEvent.click(saleRow.querySelector('summary'));
    const reconciliation = saleRow.querySelector('.sales-history-reconciliation-details');
    fireEvent.click(reconciliation.querySelector('summary'));

    expect(reconciliation).not.toHaveTextContent('Partida product-1');
    expect(reconciliation).toHaveTextContent('Importe registrado: $20.00');
  });

  it('oculta inicialmente los filtros secundarios pero permite utilizarlos', () => {
    render(<SalesHistory sales={sampleSales} />);
    expect(screen.queryByLabelText('Fecha inicial')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Más filtros/ }));
    expect(screen.getByLabelText('Fecha inicial')).toBeVisible();
    expect(screen.getByLabelText('Fecha final')).toBeVisible();
    expect(screen.getByRole('combobox', { name: 'Filtrar por estado de pago' })).toBeVisible();
  });
});
