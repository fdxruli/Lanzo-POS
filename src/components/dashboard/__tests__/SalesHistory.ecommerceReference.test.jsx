// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SalesHistory from '../SalesHistory';
import { salesRepository } from '../../../services/db/sales';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('SalesHistory ecommerce references', () => {
  it('presents the persisted lowercase disposition as a full inventory restoration', () => {
    render(<SalesHistory sales={[{
      id: 'cancelled-audit-1', folio: 'FN-01-000012', timestamp: '2027-01-01T18:00:00.000Z',
      status: 'cancelled', total: 40, items: [{ id: 'product-a', name: 'QA', quantity: 1, price: 40 }],
      cancellationDisposition: [{ lineId: 'product-a:0', action: 'restock', quantity: 1 }],
      inventoryRestored: true, inventoryReversalEventIds: ['inventory-reversal-1']
    }]} />);
    fireEvent.click(screen.getByText('FN-01-000012'));
    expect(screen.getByText('Stock devuelto completamente (1 línea, 1 pieza)')).toBeVisible();
    expect(screen.getByText(/Restitución aplicada: 1 línea, 1 pieza/)).toBeVisible();
    expect(screen.queryByText('Stock devuelto (parcial)')).not.toBeInTheDocument();
  });

  it('renders EC as the primary reference and V as a separate secondary line', () => {
    window.innerWidth = 320;
    render(
      <SalesHistory
        sales={[{
          id: 'sale-1',
          folio: 'V-000034',
          salesChannel: 'ecommerce',
          ecommerceOrderId: '11111111-1111-4111-8111-111111111111',
          ecommerceOrderCode: 'EC-00000115',
          timestamp: '2026-07-27T20:00:00.000Z',
          status: 'closed',
          total: 31,
          items: []
        }]}
      />
    );

    const primary = screen.getByText('EC-00000115');
    const secondary = screen.getByText('Venta V-000034 · Ecommerce');
    expect(primary).toHaveClass('sale-folio-tag');
    expect(secondary).toHaveClass('sale-reference-secondary');
    expect(primary).not.toContainElement(secondary);
    expect(screen.getByText('$31.00')).toBeVisible();
    expect(screen.getByText('Ecommerce')).toBeVisible();
  });

  it('keeps the original financial folio distinct from the station operating folio', () => {
    render(
      <SalesHistory
        sales={[{
          id: 'sale-3', folio: 'V-000067', pos_folio: 'FM-01-000067',
          salesChannel: 'ecommerce', ecommerceOrderId: '11111111-1111-4111-8111-111111111111',
          ecommerceOrderCode: 'EC-00000116', timestamp: '2026-07-27T20:00:00.000Z',
          status: 'closed', total: 10, items: []
        }]}
      />
    );

    expect(screen.getByText('EC-00000116')).toBeVisible();
    expect(screen.getByText('Venta V-000067 · Ecommerce')).toBeVisible();
    fireEvent.click(screen.getByText('Referencias para conciliación'));
    expect(screen.getByText('Folio financiero original:').parentElement).toHaveTextContent('V-000067');
    expect(screen.getByText('Folio operativo POS:').parentElement).toHaveTextContent('FM-01-000067');
  });

  it('keeps report rows readable while hiding cancellation actions without refunds', () => {
    render(
      <SalesHistory
        sales={[{
          id: 'sale-report-only',
          folio: 'V-000036',
          timestamp: '2026-07-27T20:00:00.000Z',
          status: 'closed',
          total: 31,
          items: []
        }]}
        canManageRefunds={false}
      />
    );

    expect(screen.getByText('V-000036')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Cancelar venta/i })).not.toBeInTheDocument();
  });

  it('shows the existing cancellation action when refunds authority is explicit', () => {
    render(
      <SalesHistory
        sales={[{
          id: 'sale-refunds',
          folio: 'V-000037',
          timestamp: '2026-07-27T20:00:00.000Z',
          status: 'closed',
          total: 31,
          items: []
        }]}
        canManageRefunds
      />
    );

    expect(screen.getByRole('button', { name: /Cancelar venta/i })).toBeEnabled();
  });

  it('keeps a local V folio as the only sale reference', () => {
    render(
      <SalesHistory
        sales={[{
          id: 'sale-2',
          folio: 'V-000035',
          timestamp: '2026-07-27T20:00:00.000Z',
          status: 'closed',
          total: 31,
          items: []
        }]}
      />
    );

    expect(screen.getByText('V-000035')).toBeVisible();
    expect(screen.queryByText(/Venta V-000035/)).not.toBeInTheDocument();
    expect(screen.queryByText('Ecommerce')).not.toBeInTheDocument();
  });

  it('offers the secondary receipt action to a Reports-only operator without refund authority', () => {
    render(
      <SalesHistory
        sales={[{
          id: 'sale-receipt-read-only',
          folio: 'V-000091',
          timestamp: '2026-07-27T20:00:00.000Z',
          status: 'closed',
          total: 31,
          items: []
        }]}
        source={{ mode: 'local', final: false }}
        salesHistoryContextKey="local-receipt-test"
        canManageRefunds={false}
      />
    );

    fireEvent.click(screen.getByText('V-000091'));
    expect(screen.getByRole('button', { name: 'Ver comprobante' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /Cancelar venta/i })).not.toBeInTheDocument();
  });

  it('does not offer a receipt for split parents, pending rows, or shadow rows', () => {
    const { container } = render(
      <SalesHistory
        sales={[
          { id: 'split-parent-01', folio: 'POS-PARENT', splitChildIds: ['child-1', 'child-2'], status: 'cancelled', total: 31, items: [] },
          { id: 'pending-sale-01', folio: 'POS-PENDING', status: 'open', total: 31, items: [] },
          { id: 'shadow-sale-01', folio: 'POS-SHADOW', status: 'closed', sourceMode: 'shadow', total: 31, items: [] }
        ]}
        source={{ mode: 'local', final: false }}
        salesHistoryContextKey="local-receipt-test"
      />
    );

    Array.from(container.querySelectorAll('.sale-item > summary')).forEach((summary) => fireEvent.click(summary));
    expect(screen.queryByRole('button', { name: 'Ver comprobante' })).not.toBeInTheDocument();
  });

  it('offers a receipt for a confirmed child only after expanding its split parent', async () => {
    const confirmedChild = {
      id: 'split-child-confirmed', splitParentId: 'split-parent-02', splitLabel: 'Mesa A',
      status: 'closed', total: 12, items: []
    };
    const pendingChild = {
      id: 'split-child-pending', splitParentId: 'split-parent-02', splitLabel: 'Mesa B',
      status: 'open', total: 8, items: []
    };
    const getSalesByIds = vi.spyOn(salesRepository, 'getSalesByIds').mockResolvedValue([
      confirmedChild, pendingChild
    ]);
    render(
      <SalesHistory
        sales={[{
          id: 'split-parent-02', folio: 'POS-PARENT-02',
          splitChildIds: [confirmedChild.id, pendingChild.id], status: 'cancelled', total: 20, items: []
        }]}
        source={{ mode: 'local', final: false }}
        salesHistoryContextKey="local-split-receipt-test"
      />
    );

    fireEvent.click(screen.getByText('POS-PARENT-02'));
    expect(screen.queryByRole('button', { name: 'Ver comprobante' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Ver 2 Pagos' }));
    await waitFor(() => expect(getSalesByIds).toHaveBeenCalledWith([confirmedChild.id, pendingChild.id]));

    const confirmedCard = await screen.findByText('Mesa A');
    const pendingCard = screen.getByText('Mesa B');
    expect(confirmedCard.closest('.split-child-card')).toContainElement(
      screen.getByRole('button', { name: 'Ver comprobante' })
    );
    expect(pendingCard.closest('.split-child-card')).not.toContainElement(
      screen.getByRole('button', { name: 'Ver comprobante' })
    );
    expect(screen.queryByRole('button', { name: /Cancelar venta/i })).not.toBeInTheDocument();
  });
});
