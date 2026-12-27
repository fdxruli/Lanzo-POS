// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CashDenominationCounter from '../CashDenominationCounter';

afterEach(cleanup);

const setPieces = (label, value) => {
  fireEvent.change(screen.getByRole('textbox', { name: `Cantidad de piezas: ${label}` }), {
    target: { value: String(value) }
  });
};

const ControlledCounterHarness = ({ onChange, expectedAmount, inputId, initialValue = '' }) => {
  const [value, setValue] = useState(initialValue);
  return (
    <CashDenominationCounter
      value={value}
      onChange={(nextValue) => {
        setValue(nextValue);
        onChange(nextValue);
      }}
      expectedAmount={expectedAmount}
      inputId={inputId}
    />
  );
};

describe('CashDenominationCounter', () => {
  it('keeps empty assisted counts pending, accepts explicit zero, and returns to pending when cleared', () => {
    const onChange = vi.fn();
    render(<ControlledCounterHarness onChange={onChange} expectedAmount="25" inputId="cash-empty" />);

    fireEvent.click(screen.getByRole('radio', { name: 'Conteo por denominaciones' }));
    expect(screen.getByText('Pendiente de conteo')).toBeVisible();
    expect(screen.getByText('No determinada')).toBeVisible();
    expect(onChange).toHaveBeenLastCalledWith(null);
    expect(screen.queryByText('Faltante')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Confirmar que no hay efectivo físico' }));
    expect(screen.getByText('Total contado').nextElementSibling).toHaveTextContent('$0.00');
    expect(screen.getByText('Faltante').nextElementSibling).toHaveTextContent(/^\$25\.00$/);
    expect(onChange).toHaveBeenLastCalledWith('0');

    setPieces('Billete de $20', 1);
    setPieces('Billete de $20', '');
    expect(screen.getByText('Pendiente de conteo')).toBeVisible();
    expect(screen.getByText('No determinada')).toBeVisible();
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it('does not calculate a difference against zero when the expected amount is unavailable', () => {
    const onChange = vi.fn();
    render(<ControlledCounterHarness onChange={onChange} expectedAmount={null} inputId="cash-no-expected" />);

    fireEvent.click(screen.getByRole('radio', { name: 'Conteo por denominaciones' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar que no hay efectivo físico' }));

    expect(screen.getByText('Total contado').nextElementSibling).toHaveTextContent('$0.00');
    expect(screen.getByText('Diferencia').nextElementSibling).toHaveTextContent('No determinada');
    expect(screen.queryByText('Caja cuadrada')).not.toBeInTheDocument();
  });

  it('does not reuse a manual amount as an assisted count and restores the manual draft', () => {
    const onChange = vi.fn();
    render(<ControlledCounterHarness
      onChange={onChange}
      expectedAmount="25"
      inputId="cash-mode-switch"
      initialValue="25.00"
    />);

    fireEvent.click(screen.getByRole('radio', { name: 'Conteo por denominaciones' }));
    expect(screen.getByText('Pendiente de conteo')).toBeVisible();
    expect(onChange).toHaveBeenLastCalledWith(null);
    fireEvent.click(screen.getByRole('radio', { name: 'Total manual' }));
    expect(screen.getByLabelText('Efectivo contado')).toHaveValue(25);
    expect(onChange).toHaveBeenLastCalledWith('25.00');
  });

  it('counts MXN denominations exactly, shows a 50-cent shortage, and keeps counts editable', () => {
    const onChange = vi.fn();
    render(
      <ControlledCounterHarness
        onChange={onChange}
        expectedAmount="355.50"
        inputId="cash-count-test"
      />
    );

    fireEvent.click(screen.getByRole('radio', { name: 'Conteo por denominaciones' }));
    setPieces('Billete de $200', 1);
    setPieces('Billete de $100', 1);
    setPieces('Billete de $20', 2);
    setPieces('Moneda de $10', 1);
    setPieces('Moneda de $5', 1);
    setPieces('Moneda de 50 centavos', 1);

    expect(screen.getByText('Subtotal billetes').nextElementSibling).toHaveTextContent('$340.00');
    expect(screen.getByText('Total contado').nextElementSibling).toHaveTextContent('$355.50');
    expect(screen.getByText('Caja cuadrada').nextElementSibling).toHaveTextContent(/^\$0\.00$/);
    expect(onChange).toHaveBeenLastCalledWith('355.5');

    setPieces('Moneda de 50 centavos', '');
    expect(screen.getByText('Total contado').nextElementSibling).toHaveTextContent('$355.00');
    expect(screen.getByText('Faltante')).toBeVisible();
    expect(screen.getByText('Faltante').nextElementSibling).toHaveTextContent(/^\$0\.50$/);
    expect(onChange).toHaveBeenLastCalledWith('355');

    fireEvent.click(screen.getByRole('radio', { name: 'Total manual' }));
    expect(screen.getByLabelText('Efectivo contado')).toHaveProperty('value', '');
    expect(onChange).toHaveBeenLastCalledWith('');
    fireEvent.click(screen.getByRole('radio', { name: 'Conteo por denominaciones' }));
    expect(screen.getByLabelText('Cantidad de piezas: Billete de $200')).toHaveValue('1');
    expect(screen.getByText('Total contado').nextElementSibling).toHaveTextContent('$355.00');
  });

  it('accepts only whole non-negative piece counts', () => {
    render(
      <CashDenominationCounter
        value=""
        onChange={vi.fn()}
        expectedAmount="0"
        inputId="cash-count-validation"
      />
    );

    fireEvent.click(screen.getByRole('radio', { name: 'Conteo por denominaciones' }));
    fireEvent.click(screen.getByText('Más centavos (20¢, 10¢ y 5¢)'));
    const quantity = screen.getByRole('textbox', { name: 'Cantidad de piezas: Moneda de 20 centavos' });
    fireEvent.change(quantity, { target: { value: '1.5' } });
    expect(quantity).toHaveValue('');
    fireEvent.change(quantity, { target: { value: '-1' } });
    expect(quantity).toHaveValue('');
    fireEvent.change(quantity, { target: { value: '3' } });
    expect(quantity).toHaveValue('3');
    expect(screen.getByText('Total contado').nextElementSibling).toHaveTextContent('$0.60');
    fireEvent.change(screen.getByRole('textbox', { name: 'Cantidad de piezas: Moneda de 5 centavos' }), { target: { value: '1' } });
    expect(screen.getByText('Total contado').nextElementSibling).toHaveTextContent('$0.65');
  });
});
