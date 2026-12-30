// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import TopCustomers from '../TopCustomers';

afterEach(cleanup);

describe('small customer purchase ranking', () => {
  it('uses the supplied period, ranks by purchase amount, and keeps contact details out', () => {
    const customers = [{ id: 'a', name: 'Cliente A', phone: '5551234567' }];
    const sales = [
      { id: 'a-1', status: 'closed', customerId: 'a', total: 25, customerPhone: '5551234567' },
      { id: 'a-2', status: 'closed', customerId: 'a', total: 35 },
      { id: 'b-1', status: 'closed', customerId: 'b', customerName: 'Cliente B', total: 100 },
      { id: 'general-1', status: 'closed', customerId: 'general', customerName: 'Cliente General', total: 999 },
      { id: 'c-1', status: 'closed', customerId: 'c', customerName: 'Cliente C', total: 200, fulfillmentStatus: 'cancelled' }
    ];
    const { container, rerender } = render(<TopCustomers customers={customers} sales={sales} limit={2} />);
    expect(screen.getByRole('heading', { name: 'Clientes con mayor importe de compra' })).toBeVisible();
    expect(screen.getByText('Ventas del período disponibles en este dispositivo.')).toBeVisible();
    const rows = container.querySelectorAll('.top-customer-item');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText('Cliente B')).toBeVisible();
    expect(within(rows[0]).getByText('$100.00')).toBeVisible();
    expect(within(rows[1]).getByText('Cliente A')).toBeVisible();
    expect(within(rows[1]).getByText('$60.00')).toBeVisible();
    expect(within(rows[1]).getByText('2 compras')).toBeVisible();
    expect(screen.queryByText('5551234567')).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    rerender(<TopCustomers customers={customers} sales={[]} limit={2} />);
    expect(screen.getByText('No hay compras asociadas a clientes en este período.')).toBeVisible();
  });

  it('recovers a historical line total when the sale total is absent and keeps its recorded discount', () => {
    const sales = [
      {
        id: 'sale-a', status: 'closed', customerId: 'a', customerName: 'Cliente A',
        discountTotal: 10,
        items: [{ id: 'line-a', name: 'Artículo', quantity: 1, lineSubtotal: 100, lineTotal: 90, discountAmount: 10 }]
      },
      { id: 'sale-b', status: 'closed', customerId: 'b', customerName: 'Cliente B', total: 50, discountTotal: 0 }
    ];

    const { container } = render(<TopCustomers sales={sales} />);
    const rows = container.querySelectorAll('.top-customer-item');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText('Cliente A')).toBeVisible();
    expect(within(rows[0]).getByText('$90.00')).toBeVisible();
    expect(within(rows[1]).getByText('Cliente B')).toBeVisible();
    expect(within(rows[1]).getByText('$50.00')).toBeVisible();
    expect(screen.queryByText(/Cobertura incompleta/)).not.toBeInTheDocument();
  });

  it('distinguishes a confirmed zero from an unknown historical amount and does not certify a winner', () => {
    const sales = [
      { id: 'sale-known', status: 'closed', customerId: 'known', customerName: 'Cliente Conocido', total: 0, discountTotal: 0 },
      { id: 'sale-known-unknown', status: 'closed', customerId: 'known', customerName: 'Cliente Conocido', items: [{ id: 'item-partial', name: 'Producto', quantity: 1, price: 100 }] },
      {
        id: 'sale-unknown', status: 'closed', customerId: 'unknown', customerName: 'Cliente Histórico',
        items: [{ id: 'item-unknown', name: 'Producto', quantity: 1, price: 100 }]
      },
      { id: 'sale-open', status: 'open', customerId: 'open', customerName: 'Cliente Abierto', total: 999, discountTotal: 0 },
      { id: 'sale-cancelled', status: 'closed', cancelledAt: '2026-12-26T10:00:00Z', customerId: 'cancelled', customerName: 'Cliente Cancelado', total: 500, discountTotal: 0 },
      { id: 'refund', status: 'closed', type: 'refund', customerId: 'refund', customerName: 'Devolución', total: 500, discountTotal: 0 },
      { id: 'walk-in', status: 'closed', customerId: 'general', customerName: 'Cliente General', total: 1000, discountTotal: 0 },
      { id: 'no-link', status: 'closed', customerName: 'Sin identidad', total: 900, discountTotal: 0 }
    ];

    const { container } = render(<TopCustomers sales={sales} />);
    expect(screen.getByText('$0.00 · parcial')).toBeVisible();
    expect(screen.getByText('2 compras')).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('Cobertura incompleta');
    expect(screen.getByRole('status')).toHaveTextContent('no se puede confirmar el primer lugar');
    expect(container.querySelector('.top-customer-badge')).not.toBeInTheDocument();
    expect(screen.queryByText('Cliente Abierto')).not.toBeInTheDocument();
    expect(screen.queryByText('Cliente Cancelado')).not.toBeInTheDocument();
    expect(screen.queryByText('Devolución')).not.toBeInTheDocument();
    expect(screen.queryByText('Cliente General')).not.toBeInTheDocument();
    expect(screen.queryByText('Sin identidad')).not.toBeInTheDocument();
  });

  it('adds multiple sales in cents and updates immediately when the supplied period changes', () => {
    const { rerender } = render(<TopCustomers sales={[
      { id: 'one', status: 'closed', customerId: 'a', customerName: 'Cliente A', total: '0.10', discountTotal: 0 },
      { id: 'two', status: 'completed', customerId: 'a', customerName: 'Cliente A', total: '0.20', discountTotal: 0 }
    ]} />);
    expect(screen.getByText('$0.30')).toBeVisible();
    expect(screen.getByText('2 compras')).toBeVisible();

    rerender(<TopCustomers sales={[
      { id: 'three', status: 'closed', customerId: 'b', customerName: 'Cliente B', total: 4.25, discountTotal: 0 }
    ]} />);
    expect(screen.getByText('Cliente B')).toBeVisible();
    expect(screen.getByText('$4.25')).toBeVisible();
    expect(screen.queryByText('Cliente A')).not.toBeInTheDocument();
  });

  it('recognizes the no-id public general snapshot without calling it unknown customer coverage', () => {
    render(<TopCustomers sales={[
      { id: 'walk-in', status: 'closed', customerName: 'Público general', total: 0, discountTotal: 0 }
    ]} />);
    expect(screen.getByText('No hay compras asociadas a clientes en este período.')).toBeVisible();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
