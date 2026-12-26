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
      { customerId: 'a', total: 25, customerPhone: '5551234567' },
      { customerId: 'a', total: 35 },
      { customerId: 'b', customerName: 'Cliente B', total: 100 },
      { customerId: 'general', customerName: 'Cliente General', total: 999 },
      { customerId: 'c', customerName: 'Cliente C', total: 200, fulfillmentStatus: 'cancelled' }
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
});
