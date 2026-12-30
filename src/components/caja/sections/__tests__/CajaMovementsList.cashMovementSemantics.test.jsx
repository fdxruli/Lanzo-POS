// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import CajaMovementsList from '../CajaMovementsList';

afterEach(cleanup);

const movements = [
  { id: 'cash-sale', tipo: 'venta_efectivo', monto: '20', concepto: 'Venta en efectivo' },
  { id: 'cash-payment', tipo: 'abono_cliente', monto: '10', concepto: 'Abono recibido en efectivo' },
  { id: 'card-sale', tipo: 'venta_tarjeta', monto: '30', concepto: 'Venta con tarjeta' },
  { id: 'cash-refund', tipo: 'cancelacion_venta', monto: '20', concepto: 'Cancelación de venta' },
  { id: 'credit-refund', tipo: 'cancelacion_abono_inicial', monto: '5', concepto: 'Cancelación de abono inicial' },
  { id: 'deleted-sale', tipo: 'venta_eliminada', monto: '6', concepto: 'Venta eliminada' },
  { id: 'waste', tipo: 'merma', monto: '2', concepto: 'Merma de producto' }
];

const setFilter = (value) => fireEvent.change(
  screen.getByRole('combobox', { name: 'Filtrar por tipo de movimiento' }),
  { target: { value } }
);

describe('CajaMovementsList cash movement semantics', () => {
  it('filters only real cash inflows as entradas', () => {
    render(<CajaMovementsList movimientos={movements} isCloudCash />);

    setFilter('entrada');

    expect(screen.getByText('2 de 7')).toBeVisible();
    expect(screen.getByText('Venta en efectivo')).toBeVisible();
    expect(screen.getByText('Abono recibido en efectivo')).toBeVisible();
    expect(screen.queryByText('card-sale')).not.toBeInTheDocument();
    expect(screen.queryByText('Cancelación de venta')).not.toBeInTheDocument();
  });

  it('shows PRO cash reversals as negative salida movements', () => {
    render(<CajaMovementsList movimientos={movements} isCloudCash />);

    setFilter('salida');

    expect(screen.getByText('2 de 7')).toBeVisible();
    expect(screen.getByText('Devolución en efectivo')).toBeVisible();
    expect(screen.getByText('Devolución de abono')).toBeVisible();
    expect(screen.getByText('-$20.00')).toBeVisible();
    expect(screen.getByText('-$5.00')).toBeVisible();
    expect(screen.queryByText('Venta con tarjeta')).not.toBeInTheDocument();
  });

  it('keeps non-cash sales and informational records out of cash totals', () => {
    render(<CajaMovementsList movimientos={movements} isCloudCash />);

    setFilter('sin_efecto_efectivo');

    expect(screen.getByText('3 de 7')).toBeVisible();
    expect(screen.getByText('$30.00')).toBeVisible();
    expect(screen.queryByText('+$30.00')).not.toBeInTheDocument();
    expect(screen.getByText('Pago no efectivo')).toBeVisible();
    expect(screen.getByText('Pago no efectivo · método no especificado')).toBeVisible();
    expect(screen.getAllByText('Venta eliminada')).toHaveLength(2);
    expect(screen.getByText('Merma')).toBeVisible();
  });

  it('labels financed credit without a cash inflow sign and includes it in the no-cash filter', () => {
    render(<CajaMovementsList movimientos={[
      {
        id: 'credit-sale:credit-info',
        tipo: 'venta_credito',
        monto: '120',
        concepto: 'V-000003',
        fecha: '2026-06-14T12:00:00.000Z',
        sale: { id: 'credit-sale', folio: 'V-000003' }
      }
    ]} isCloudCash />);

    expect(screen.getByText('Crédito/Fiado')).toBeVisible();
    expect(screen.getByText('$120.00')).toBeVisible();
    expect(screen.queryByText('+$120.00')).not.toBeInTheDocument();

    setFilter('sin_efecto_efectivo');
    expect(screen.getByText('1 de 1')).toBeVisible();
    expect(screen.getByText('V-000003')).toBeVisible();

    fireEvent.change(screen.getByRole('textbox', { name: 'Buscar movimientos por concepto' }), {
      target: { value: 'V-000003' }
    });
    expect(screen.getByText('Crédito/Fiado')).toBeVisible();
  });

  it('shows a sale movement in the business timezone', () => {
    const timestamp = '2026-11-18T09:30:00.000Z';
    const timeZone = 'America/Merida';
    render(<CajaMovementsList
      movimientos={[{ id: 'cash-sale-time', tipo: 'venta', monto: '50', fecha: timestamp, concepto: 'FM-01-000013' }]}
      businessTimezone={timeZone}
    />);

    const movementTime = screen.getByText('18/11/2026, 03:30:00', { selector: 'time' });
    expect(movementTime).toHaveAttribute('datetime', timestamp);
  });

  it('uses clear adjustment labels while preserving the internal movement type', () => {
    render(<CajaMovementsList movimientos={[
      { id: 'adjust-in', tipo: 'ajuste_entrada', monto: '5', concepto: 'Conteo físico' },
      { id: 'adjust-out', tipo: 'ajuste_salida', monto: '3', concepto: 'Conteo físico' }
    ]} />);

    expect(screen.getByText('[Ajuste de entrada] Conteo físico')).toBeVisible();
    expect(screen.getByText('[Ajuste de salida] Conteo físico')).toBeVisible();
    expect(screen.getByText('+$5.00')).toBeVisible();
    expect(screen.getByText('-$3.00')).toBeVisible();
  });

  it('does not invent zero amounts for unverifiable historical outflows', () => {
    render(<CajaMovementsList historical movimientos={[
      { id: 'real-zero', tipo: 'salida', monto: '0', amount: '0', concepto: 'Cero acreditado' },
      { id: 'valid-alias', tipo: 'salida', amount: '2.50', concepto: 'Alias válido' },
      { id: 'missing', tipo: 'salida', concepto: 'Sin importe' },
      { id: 'null', tipo: 'salida', monto: null, concepto: 'Importe nulo' },
      { id: 'empty', tipo: 'salida', amount: '', concepto: 'Importe vacío' },
      { id: 'invalid', tipo: 'salida', amount: 'not-money', concepto: 'Importe inválido' },
      { id: 'conflict', tipo: 'salida', monto: '10', amount: '11', concepto: 'Aliases distintos' },
      { id: 'fund-adjustment', tipo: 'fondo_inicial_ajuste', metadata: { delta: '-3.25' }, concepto: 'Ajuste de fondo' }
    ]} />);

    expect(screen.getByText('-$0.00')).toBeVisible();
    expect(screen.getByText('-$2.50')).toBeVisible();
    expect(screen.getByText('-$3.25')).toBeVisible();
    expect(screen.getAllByText('No disponible')).toHaveLength(5);
    expect(screen.getByText('Aliases distintos').parentElement).not.toHaveTextContent('-$10.00');
  });
});
