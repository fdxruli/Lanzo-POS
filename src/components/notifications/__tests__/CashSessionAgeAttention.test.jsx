// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CashSessionAgeAttention from '../CashSessionAgeAttention';

afterEach(cleanup);

describe('CashSessionAgeAttention', () => {
  it('groups age reminders, identifies each age range, and preserves the three day recommendation', () => {
    const onReview = vi.fn();
    render(
      <CashSessionAgeAttention
        attention={{ status: 'success', pendingCount: 2, reviewCount: 1 }}
        onReview={onReview}
      />
    );

    expect(screen.getByRole('heading', {
      name: 'Hay 2 turnos abiertos con recordatorios de antigüedad'
    })).toBeInTheDocument();
    expect(screen.getByText(/1 turno abierto desde hace más de 24 horas/)).toBeInTheDocument();
    expect(screen.getByText(/Por sí solo no indica un descuadre/)).toBeInTheDocument();
    expect(screen.getByText(/1 turno abierto desde hace 3 días o más/)).toBeInTheDocument();
    expect(screen.getByText(/Te recomendamos revisar este turno y realizar el corte cuando corresponda/)).toBeInTheDocument();
    expect(document.querySelector('.cash-session-age-attention')).toHaveAttribute('data-priority', 'recommendation');
    fireEvent.click(screen.getByRole('button', { name: 'Revisar cajas' }));
    expect(onReview).toHaveBeenCalledTimes(1);
  });

  it('names a single three day session directly and uses the clock recommendation variant', () => {
    render(
      <CashSessionAgeAttention
        attention={{ status: 'success', pendingCount: 1, reviewCount: 1 }}
      />
    );

    expect(screen.getByRole('heading', { name: 'Turno abierto desde hace 3 días o más' })).toBeInTheDocument();
    expect(screen.getByText(/Te recomendamos revisar este turno/)).toBeInTheDocument();
    expect(document.querySelector('.cash-session-age-attention__icon svg')).toHaveClass(/clock/i);
  });

  it('shows an unavailable state without claiming there are zero sessions', () => {
    render(
      <CashSessionAgeAttention
        attention={{ status: 'unavailable', pendingCount: 0 }}
      />
    );

    expect(screen.getByRole('heading', {
      name: 'Consulta de turnos no disponible'
    })).toBeInTheDocument();
    expect(screen.getByText(/No se pudo verificar el estado de Caja/)).toBeInTheDocument();
    expect(screen.queryByText(/Tienes 0 cajas/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Revisar cajas' })).not.toBeInTheDocument();
  });
});
