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

  it('shows accredited details for one 24 hour session in the business timezone', () => {
    render(
      <CashSessionAgeAttention
        businessTimezone="America/Merida"
        attention={{
          status: 'success',
          pendingCount: 1,
          reviewCount: 0,
          agedSessions: [{
            session: {
              id: 'cash-private-id',
              actor_key: 'admin:private-key',
              opened_at: '2026-12-08T21:58:04.000Z',
              responsible_name: 'Ana López',
              device_name: 'Caja mostrador',
              expected_cash_total: '580.25'
            },
            age: { level: 'important', label: 'Abierta hace 1 día', durationLabel: 'Abierta hace 1 día' }
          }]
        }}
      />
    );

    expect(screen.getByText('08/12/2026, 15:58:04')).toBeInTheDocument();
    expect(screen.getByText('Abierta hace 1 día')).toBeInTheDocument();
    expect(screen.getByText('Ana López')).toBeInTheDocument();
    expect(screen.getByText('Caja mostrador')).toBeInTheDocument();
    expect(screen.getByText('$580.25')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('cash-private-id');
    expect(document.body.textContent).not.toContain('admin:private-key');
  });

  it('shows one 72 hour session as a recommendation and gives honest fallbacks for missing identity', () => {
    render(
      <CashSessionAgeAttention
        businessTimezone="America/Merida"
        attention={{
          status: 'success',
          pendingCount: 1,
          reviewCount: 1,
          agedSessions: [{
            session: { id: 'cash-no-private-label', status: 'open', opened_at: '2026-12-08T21:58:04.000Z' },
            age: { level: 'review', label: 'Abierta hace 3 días', durationLabel: 'Abierta hace 3 días' }
          }]
        }}
      />
    );

    expect(screen.getByText('Fecha y hora de apertura')).toBeInTheDocument();
    expect(screen.getByText('Responsable')).toBeInTheDocument();
    expect(screen.getAllByText('No disponible')).toHaveLength(2);
    expect(screen.getByText('Estación no verificada')).toBeInTheDocument();
    expect(screen.getByText('Efectivo teórico')).toBeInTheDocument();
    expect(screen.getByText('Turno abierto desde hace 3 días o más')).toBeInTheDocument();
    expect(screen.getByText(/Te recomendamos revisar este turno/)).toBeInTheDocument();
  });

  it('keeps multiple sessions grouped without listing private or station details in the alert', () => {
    render(
      <CashSessionAgeAttention
        businessTimezone="America/Merida"
        attention={{
          status: 'success',
          pendingCount: 2,
          reviewCount: 1,
          agedSessions: [
            {
              session: { id: 'cash-one', responsible_name: 'Ana López', device_name: 'Caja uno' },
              age: { level: 'review', durationLabel: 'Abierta hace 3 días' }
            },
            {
              session: { id: 'cash-two', responsible_name: 'Luis Pérez', device_name: 'Caja dos' },
              age: { level: 'important', durationLabel: 'Abierta hace 1 día' }
            }
          ]
        }}
      />
    );

    expect(screen.getByRole('heading', { name: 'Hay 2 turnos abiertos con recordatorios de antigüedad' })).toBeInTheDocument();
    expect(screen.queryByText('Ana López')).not.toBeInTheDocument();
    expect(screen.queryByText('Luis Pérez')).not.toBeInTheDocument();
    expect(screen.queryByText('Caja uno')).not.toBeInTheDocument();
    expect(screen.queryByText('Caja dos')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Revisar cajas' })).toBeInTheDocument();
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
