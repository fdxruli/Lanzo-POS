// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AuditModal from '../AuditModal';

afterEach(cleanup);

const setPieces = (label, value) => {
  fireEvent.change(screen.getByRole('textbox', { name: `Cantidad de piezas: ${label}` }), {
    target: { value: String(value) }
  });
};

const deferred = () => {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
};

describe('AuditModal assisted cash count', () => {
  it('preserves denomination counts and the next-shift fund when expected cash refreshes', async () => {
    const firstCalculation = vi.fn().mockResolvedValue('100');
    const view = render(
      <AuditModal show onClose={vi.fn()} onConfirmAudit={vi.fn()}
        caja={{ id: 'cash-owner', cloudCash: true }} calcularTeorico={firstCalculation} />
    );

    await waitFor(() => expect(firstCalculation).toHaveBeenCalledWith(true));
    fireEvent.click(screen.getByRole('radio', { name: 'Conteo por denominaciones' }));
    setPieces('Billete de $100', 1);
    fireEvent.change(screen.getByLabelText(/Fondo declarado para el siguiente turno/), { target: { value: '40' } });

    const refreshedCalculation = vi.fn().mockResolvedValue('120');
    view.rerender(
      <AuditModal show onClose={vi.fn()} onConfirmAudit={vi.fn()}
        caja={{ id: 'cash-owner', cloudCash: true, expected_cash_total: '120' }}
        calcularTeorico={refreshedCalculation} />
    );

    await waitFor(() => expect(screen.getByText('Faltante')).toBeVisible());
    expect(screen.getByRole('textbox', { name: 'Cantidad de piezas: Billete de $100' })).toHaveValue('1');
    expect(screen.getByLabelText(/Fondo declarado para el siguiente turno/)).toHaveValue(40);
    const countResult = screen.getByText('Total contado').parentElement.parentElement;
    expect(within(countResult).getByText('$100.00')).toBeVisible();
    expect(within(countResult).getByText('$20.00')).toBeVisible();
  });

  it('ignores an earlier expected-cash response that resolves after a newer refresh', async () => {
    const earlier = deferred();
    const latest = deferred();
    const earlierCalculation = vi.fn().mockReturnValue(earlier.promise);
    const view = render(
      <AuditModal show onClose={vi.fn()} onConfirmAudit={vi.fn()}
        caja={{ id: 'cash-owner', cloudCash: true }} calcularTeorico={earlierCalculation} />
    );
    await waitFor(() => expect(earlierCalculation).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('radio', { name: 'Conteo por denominaciones' }));
    setPieces('Billete de $100', 1);

    const latestCalculation = vi.fn().mockReturnValue(latest.promise);
    view.rerender(
      <AuditModal show onClose={vi.fn()} onConfirmAudit={vi.fn()}
        caja={{ id: 'cash-owner', cloudCash: true, expected_cash_total: '120' }}
        calcularTeorico={latestCalculation} />
    );
    await waitFor(() => expect(latestCalculation).toHaveBeenCalledTimes(1));
    await act(async () => latest.resolve('120'));
    expect(await screen.findByText('Faltante')).toBeVisible();
    await act(async () => earlier.resolve('90'));

    expect(screen.getByText('Faltante').nextElementSibling).toHaveTextContent('$20.00');
  });

  it('reinitializes the form only when the active cash session changes and accepts a real zero', async () => {
    const view = render(
      <AuditModal show onClose={vi.fn()} onConfirmAudit={vi.fn()}
        caja={{ id: 'cash-owner-1', cloudCash: true }}
        calcularTeorico={vi.fn().mockResolvedValue('100')} />
    );
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Efectivo esperado recibido de Cloud'));
    fireEvent.change(screen.getByLabelText(/Monto físico total/), { target: { value: '80' } });
    fireEvent.change(screen.getByLabelText(/Fondo declarado para el siguiente turno/), { target: { value: '20' } });

    view.rerender(
      <AuditModal show onClose={vi.fn()} onConfirmAudit={vi.fn()}
        caja={{ id: 'cash-owner-2', cloudCash: true, expected_cash_total: '0' }}
        calcularTeorico={vi.fn().mockResolvedValue('0')} />
    );

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Efectivo esperado recibido de Cloud'));
    expect(screen.getByRole('radio', { name: 'Total manual' })).toBeChecked();
    expect(screen.getByLabelText(/Monto físico total/)).toHaveValue(null);
    expect(screen.getByLabelText(/Fondo declarado para el siguiente turno/)).toHaveValue(null);

    fireEvent.change(screen.getByLabelText(/Monto físico total/), { target: { value: '0' } });
    fireEvent.change(screen.getByLabelText(/Fondo declarado para el siguiente turno/), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: /verificar cuadre/i }));
    expect(screen.getByText('Total Teórico').nextElementSibling).toHaveTextContent('$0.00');
    expect(screen.getByText('✓ CAJA CUADRADA')).toBeVisible();
  });

  it('returns to count review when expected cash changes during confirmation without losing the form', async () => {
    const view = render(
      <AuditModal show onClose={vi.fn()} onConfirmAudit={vi.fn()}
        caja={{ id: 'cash-owner', cloudCash: true }}
        calcularTeorico={vi.fn().mockResolvedValue('100')} />
    );
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Efectivo esperado recibido de Cloud'));
    fireEvent.change(screen.getByLabelText(/Monto físico total/), { target: { value: '70' } });
    fireEvent.change(screen.getByLabelText(/Fondo declarado para el siguiente turno/), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: /verificar cuadre/i }));
    fireEvent.click(screen.getByRole('button', { name: /verificar cuadre/i }));
    fireEvent.change(screen.getByLabelText(/Comentario de Diferencia/), {
      target: { value: 'Conteo físico revisado' }
    });
    expect(screen.getByRole('button', { name: /confirmar y cerrar caja/i })).toBeEnabled();

    view.rerender(
      <AuditModal show onClose={vi.fn()} onConfirmAudit={vi.fn()}
        caja={{ id: 'cash-owner', cloudCash: true, expected_cash_total: '120' }}
        calcularTeorico={vi.fn().mockResolvedValue('120')} />
    );

    await waitFor(() => expect(screen.getByRole('button', { name: /verificar cuadre/i })).toBeEnabled());
    expect(screen.getByLabelText(/Monto físico total/)).toHaveValue(70);
    expect(screen.getByLabelText(/Fondo declarado para el siguiente turno/)).toHaveValue(20);
    fireEvent.click(screen.getByRole('button', { name: /verificar cuadre/i }));
    fireEvent.click(screen.getByRole('button', { name: /verificar cuadre/i }));
    expect(screen.getByLabelText(/Comentario de Diferencia/)).toHaveValue('Conteo físico revisado');
  });

  it('does not compare a physical count with zero when expected cash is unavailable', async () => {
    render(
      <AuditModal
        show
        onClose={vi.fn()}
        onConfirmAudit={vi.fn()}
        caja={{ id: 'cash-owner', cloudCash: true }}
        calcularTeorico={vi.fn().mockResolvedValue(null)}
      />
    );

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Efectivo esperado no disponible'));
    fireEvent.change(screen.getByLabelText(/Monto físico total/), { target: { value: '100' } });
    fireEvent.change(screen.getByLabelText(/Fondo declarado para el siguiente turno/), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Conteo por denominaciones' }));
    setPieces('Billete de $100', 1);

    expect(screen.getByRole('button', { name: /verificar cuadre/i })).toBeDisabled();
    const countResult = screen.getByText('Total contado').parentElement.parentElement;
    expect(within(countResult).getByText('Diferencia')).toBeVisible();
    expect(within(countResult).getByText('No determinada')).toBeVisible();
  });

  it('associates the next-shift fund help and preserves the physical cash limit validation', async () => {
    render(
      <AuditModal
        show
        onClose={vi.fn()}
        onConfirmAudit={vi.fn()}
        caja={{ id: 'cash-owner' }}
        calcularTeorico={vi.fn().mockResolvedValue('100')}
      />
    );

    await waitFor(() => expect(screen.getByLabelText(/Fondo declarado para el siguiente turno/)).toBeVisible());
    const fund = screen.getByLabelText(/Fondo declarado para el siguiente turno/);
    expect(fund).toHaveAttribute('aria-describedby', expect.stringContaining('audit-next-shift-fund-help'));
    expect(screen.getByText('Referencia para la próxima apertura.')).toBeVisible();
    expect(screen.getByText(/Escribe 0 si no dejas fondo/)).toBeVisible();

    fireEvent.change(screen.getByLabelText(/Monto físico total/), { target: { value: '100' } });
    fireEvent.change(fund, { target: { value: '101' } });
    expect(fund).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('no puede ser mayor al monto físico total');
    expect(screen.getByRole('button', { name: /verificar cuadre/i })).toBeDisabled();

    fireEvent.change(fund, { target: { value: '0' } });
    expect(fund).toHaveAttribute('aria-invalid', 'false');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /verificar cuadre/i })).toBeEnabled();
  });

  it('passes the exact denomination total into the existing close confirmation', async () => {
    const onConfirmAudit = vi.fn();
    const calcularTeorico = vi.fn().mockResolvedValue('355.50');
    render(
      <AuditModal
        show
        onClose={vi.fn()}
        onConfirmAudit={onConfirmAudit}
        caja={{ id: 'cash-owner' }}
        calcularTeorico={calcularTeorico}
      />
    );

    await waitFor(() => expect(calcularTeorico).toHaveBeenCalledWith(true));
    fireEvent.click(screen.getByRole('radio', { name: 'Conteo por denominaciones' }));
    setPieces('Billete de $200', 1);
    setPieces('Billete de $100', 1);
    setPieces('Billete de $20', 2);
    setPieces('Moneda de $10', 1);
    setPieces('Moneda de $5', 1);
    setPieces('Moneda de 50 centavos', 1);

    expect(screen.getByText('Total contado').nextElementSibling).toHaveTextContent('$355.50');
    const denominationResult = screen.getByText('Total contado').parentElement.parentElement;
    expect(within(denominationResult).getByText('Caja cuadrada')).toBeVisible();
    expect(within(denominationResult).getByText('$0.00')).toBeVisible();
    fireEvent.change(screen.getByLabelText(/Fondo declarado para el siguiente turno/), {
      target: { value: '0.00' }
    });
    fireEvent.click(screen.getByRole('button', { name: /verificar cuadre/i }));

    expect(screen.getByText('✓ CAJA CUADRADA')).toBeVisible();
    expect(screen.getByText('Total Físico').nextElementSibling).toHaveTextContent('$355.50');
    fireEvent.click(screen.getByRole('button', { name: /confirmar y cerrar caja/i }));

    expect(onConfirmAudit).toHaveBeenCalledWith('355.5', '0', '');
  });

  it('keeps the denomination draft available when returning from the close review', async () => {
    const calcularTeorico = vi.fn().mockResolvedValue('355.50');
    render(
      <AuditModal
        show
        onClose={vi.fn()}
        onConfirmAudit={vi.fn()}
        caja={{ id: 'cash-owner' }}
        calcularTeorico={calcularTeorico}
      />
    );

    await waitFor(() => expect(calcularTeorico).toHaveBeenCalledWith(true));
    fireEvent.click(screen.getByRole('radio', { name: 'Conteo por denominaciones' }));
    setPieces('Billete de $200', 1);
    setPieces('Billete de $100', 1);
    setPieces('Billete de $20', 2);
    setPieces('Moneda de $10', 1);
    setPieces('Moneda de $5', 1);
    setPieces('Moneda de 50 centavos', 1);
    fireEvent.change(screen.getByLabelText(/Fondo declarado para el siguiente turno/), {
      target: { value: '0.00' }
    });
    fireEvent.click(screen.getByRole('button', { name: /verificar cuadre/i }));
    fireEvent.click(screen.getByRole('button', { name: /volver/i }));

    expect(screen.getByRole('radio', { name: 'Conteo por denominaciones' })).toBeChecked();
    expect(screen.getByLabelText('Cantidad de piezas: Moneda de 50 centavos')).toHaveValue('1');
    expect(screen.getByText('Total contado').nextElementSibling).toHaveTextContent('$355.50');
  });
});
