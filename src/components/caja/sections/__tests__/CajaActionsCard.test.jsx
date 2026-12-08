// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CajaActionsCard from '../CajaActionsCard';

afterEach(cleanup);

describe('CajaActionsCard status label', () => {
  it.each([false, true])('displays the active turn in Spanish (Cloud=%s)', (isCloudCash) => {
    const onCorte = vi.fn();
    const session = Object.freeze({ id: 'cash-test', estado: 'abierta', status: 'open' });
    const { rerender } = render(
      <CajaActionsCard cajaActual={session} estadoCaja="open" isCloudCash={isCloudCash} onCorte={onCorte} />
    );
    expect(screen.getByText('Estado: abierta')).toBeVisible();
    expect(screen.queryByText('Estado: open')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Corte de caja/ }));
    expect(onCorte).toHaveBeenCalledTimes(1);
    expect(session.status).toBe('open');

    rerender(<CajaActionsCard cajaActual={session} estadoCaja="abierta" isCloudCash={isCloudCash} isReadOnly onCorte={onCorte} />);
    expect(screen.getByText('Estado: abierta')).toBeVisible();
    expect(screen.getByRole('button', { name: /Corte de caja/ })).toBeDisabled();
  });

  it('does not infer an open state from an absent status', () => {
    render(<CajaActionsCard />);
    expect(screen.queryByText(/Estado:/)).not.toBeInTheDocument();
  });
});
