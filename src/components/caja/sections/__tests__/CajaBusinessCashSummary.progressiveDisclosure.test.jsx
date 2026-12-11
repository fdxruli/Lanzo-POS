// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CajaBusinessCashSummary from '../CajaBusinessCashSummary';

afterEach(cleanup);

describe('CajaBusinessCashSummary progressive disclosure', () => {
  it('keeps each station amount and safe operational labels separate', () => {
    render(
      <CajaBusinessCashSummary
        cajaActual={{ id: 'cash-admin', actor_key: 'admin:one', device_name: 'Caja mostrador' }}
        adminOpenSessions={[
          {
            id: 'cash-admin',
            status: 'open',
            actor_key: 'admin:one',
            responsible_name: 'Ana',
            device_name: 'Caja mostrador',
            expected_cash_total: '150'
          },
          {
            id: 'cash-admin-2',
            status: 'open',
            actor_key: 'admin:one',
            responsible_name: 'Ana',
            opened_by_device_name: 'Terminal 2',
            expected_cash_total: '275'
          }
        ]}
      />
    );

    expect(screen.getByText('Cajas abiertas por estación')).toBeVisible();
    expect(screen.getByText('2 turnos abiertos')).toBeVisible();
    expect(document.querySelector('.business-cash-current-station')).toHaveTextContent('Caja mostrador');
    expect(screen.getByText('Terminal 2')).toBeVisible();
    expect(document.querySelector('.business-cash-current-station')).toHaveTextContent('$150.00');
    expect(screen.getByText('$275.00')).toBeVisible();
    expect(screen.getByText('Mi turno')).toBeVisible();
    expect(screen.getByText('Relación de estación no verificada')).toBeVisible();
    expect(screen.getByText(/Cada caja mantiene su efectivo por separado/)).toBeVisible();
    expect(screen.queryByText('$425.00')).not.toBeInTheDocument();
    expect(screen.queryByText('Resumen consolidado')).not.toBeInTheDocument();
  });

  it('highlights the requested aged session and keeps the existing review action', () => {
    const session = {
      id: 'cash-target',
      status: 'open',
      actor_key: 'admin:one',
      opened_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
      device_name: 'Caja objetivo'
    };
    const onReviewSession = vi.fn();

    render(
      <CajaBusinessCashSummary
        adminOpenSessions={[session]}
        attentionSessionId="cash-target"
        onReviewSession={onReviewSession}
      />
    );

    const row = screen.getByText('Caja objetivo').closest('article');
    expect(row).toHaveClass('business-cash-session--needs-review');
    expect(row).toHaveClass('business-cash-session--attention-target');
    expect(screen.getByText(/Requiere revisión/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Revisar' }));
    expect(onReviewSession).toHaveBeenCalledWith(session);
  });

  it('separates the verified current station from another station without combining cash', () => {
    const currentStationId = 'cash_station_device_550e8400-e29b-41d4-a716-446655440000';
    const otherStationId = 'cash_station_device_650e8400-e29b-41d4-a716-446655440001';
    render(
      <CajaBusinessCashSummary
        currentStationId={currentStationId}
        currentStationIdentityVerified
        adminOpenSessions={[
          { id: 'cash-current', status: 'open', cash_station_id: currentStationId, device_name: 'Chrome/Linux', expected_cash_total: '25' },
          { id: 'cash-other', status: 'open', cash_station_id: otherStationId, device_name: 'Chrome/Android', expected_cash_total: '50' }
        ]}
      />
    );

    const currentStation = document.querySelector('.business-cash-current-station');
    expect(currentStation).toHaveTextContent('Esta estación');
    expect(currentStation).toHaveTextContent('Efectivo esperado: $25.00');
    expect(screen.queryByText('Chrome/Linux')).not.toBeInTheDocument();
    expect(screen.getByText('Otra estación').closest('article')).toHaveTextContent('Chrome/Android');
    expect(currentStation).toHaveTextContent('$25.00');
    expect(screen.getByText('$50.00')).toBeVisible();
    expect(screen.queryByText('$75.00')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(currentStationId);
    expect(document.body.textContent).not.toContain(otherStationId);
  });

  it('states when station identity cannot be verified and does not invent a station name', () => {
    render(<CajaBusinessCashSummary adminOpenSessions={[{ id: 'cash-legacy', status: 'open', expected_cash_total: '25' }]} />);

    expect(screen.getByText(/No se pudo verificar la estación actual/)).toBeVisible();
    expect(screen.getByText(/Relación de estación no verificada/)).toBeVisible();
    expect(screen.getByText('Estación no verificada')).toBeVisible();
    expect(document.body.textContent).not.toContain('Chrome/');
  });

  it('hides the current session from the secondary list but keeps another turn at the same station', () => {
    const stationId = 'cash_station_device_550e8400-e29b-41d4-a716-446655440000';
    render(
      <CajaBusinessCashSummary
        cajaActual={{ id: 'current-turn', cash_station_id: stationId }}
        currentStationId={stationId}
        currentStationIdentityVerified
        adminOpenSessions={[
          { id: 'current-turn', status: 'open', cash_station_id: stationId, expected_cash_total: '25' },
          { id: 'same-station-next-turn', status: 'open', cash_station_id: stationId, expected_cash_total: '50' },
          { id: 'other-station', status: 'open', cash_station_id: 'cash_station_device_650e8400-e29b-41d4-a716-446655440001', expected_cash_total: '75' }
        ]}
      />
    );

    expect(screen.getByText('3 turnos abiertos')).toBeVisible();
    expect(screen.getByText('Mi turno')).toBeVisible();
    expect(screen.getByText('Misma estación · otro turno').closest('article')).toHaveTextContent('$50.00');
    expect(screen.getByText('Otra estación').closest('article')).toHaveTextContent('$75.00');
    expect(document.querySelectorAll('.business-cash-session')).toHaveLength(2);
  });
});
