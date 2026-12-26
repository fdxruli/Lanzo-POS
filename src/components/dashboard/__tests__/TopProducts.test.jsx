// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import TopProducts from '../TopProducts';

afterEach(cleanup);

const line = (id, name, quantity, lineTotal) => ({ id, name, quantity, lineTotal });

describe('small product sales ranking', () => {
  it('shows quantity and credited net amount and switches to sales amount ordering', async () => {
    const user = userEvent.setup();
    const sales = [
      { id: 'sale-a', status: 'closed', discountTotal: 0, items: [line('product-a', 'Producto A', 1.5, 30)] },
      { id: 'sale-b', status: 'closed', discountTotal: 0, items: [line('product-b', 'Producto B', 1, 40)] }
    ];

    const { container } = render(<TopProducts sales={sales} />);
    let rows = container.querySelectorAll('.top-product-item');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText('Producto A')).toBeVisible();
    expect(within(rows[0]).getByText('1.5 unid.')).toBeVisible();
    expect(within(rows[0]).getByText('$30.00')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Importe' }));
    rows = container.querySelectorAll('.top-product-item');
    expect(within(rows[0]).getByText('Producto B')).toBeVisible();
    expect(within(rows[0]).getByText('1 unid.')).toBeVisible();
    expect(within(rows[0]).getByText('$40.00')).toBeVisible();
  });

  it('shows attributed discount net and discloses when unknown sale discount can change the ranking', async () => {
    const user = userEvent.setup();
    const { container } = render(<TopProducts sales={[
      {
        id: 'discounted', status: 'closed', discountTotal: 20,
        items: [{
          id: 'product-known', name: 'Con descuento', quantity: 1,
          lineSubtotal: 100, lineTotal: 80, discountAmount: 20
        }]
      },
      {
        id: 'unknown-discount', status: 'closed', total: 90,
        items: [line('product-unknown', 'Descuento sin evidencia', 2, 100)]
      },
      { id: 'cancelled', status: 'cancelled', discountTotal: 0, items: [line('cancelled', 'Cancelado', 99, 990)] }
    ]} />);

    expect(screen.getByText('$80.00')).toBeVisible();
    expect(screen.queryByText('Cancelado')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Importe' }));
    expect(screen.getByRole('status')).toHaveTextContent('Cobertura incompleta');
    expect(screen.getByRole('status')).toHaveTextContent(/el orden es parcial/i);
    expect(container.querySelector('.top-product-rank .crown-icon')).not.toBeInTheDocument();
    expect(screen.getByText('Descuento sin evidencia')).toBeVisible();
    expect(screen.getByText('Ingreso no disponible')).toBeVisible();
  });
});
