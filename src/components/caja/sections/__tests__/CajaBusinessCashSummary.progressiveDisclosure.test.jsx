// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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
    expect(screen.getByText('Mi turno').closest('article')).toHaveTextContent('Caja mostrador');
    expect(screen.getByText('Terminal 2')).toBeVisible();
    expect(screen.getByText('Mi turno').closest('article')).toHaveTextContent('$150.00');
    expect(screen.getByText('$275.00')).toBeVisible();
    expect(screen.getByText('Relación de estación no verificada')).toBeVisible();
    expect(screen.getByText(/Cada caja mantiene su efectivo por separado/)).toBeVisible();
    expect(screen.queryByText('$425.00')).not.toBeInTheDocument();
    expect(screen.queryByText('Resumen consolidado')).not.toBeInTheDocument();
  });

  it('shows each open session timestamp in business time and does not invent a time for date-only records', () => {
    render(<CajaBusinessCashSummary
      businessTimezone="America/Merida"
      adminOpenSessions={[
        { id: 'with-time', status: 'open', device_name: 'Caja con hora', opened_at: '2026-12-08T21:58:04.000Z' },
        { id: 'date-only', status: 'open', device_name: 'Caja solo fecha', opened_at: '2026-12-08' }
      ]}
    />);

    const values = [...document.querySelectorAll('.business-cash-session-details time')];
    expect(values.map((time) => time.textContent)).toEqual(['08/12/2026, 15:58:04', '08/12/2026']);
    expect(values[0]).toHaveAttribute('datetime', '2026-12-08T21:58:04.000Z');
    expect(values[1]).toHaveAttribute('datetime', '2026-12-08');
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
    expect(screen.getByText(/Turno abierto desde hace más de 24 horas/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Revisar' }));
    expect(onReviewSession).toHaveBeenCalledWith(session);
  });

  it.each([
    [25, 'Turno abierto desde hace más de 24 horas'],
    [73, 'Turno abierto desde hace 3 días o más']
  ])('shows visible age meaning for a %s hour card without hover', (hours, ageLabel) => {
    render(
      <CajaBusinessCashSummary
        adminOpenSessions={[{
          id: `cash-${hours}-hours`,
          status: 'open',
          actor_key: 'admin:one',
          responsible_name: 'Ana López',
          device_name: 'Caja mostrador',
          opened_at: new Date(Date.now() - hours * 60 * 60 * 1000).toISOString(),
          expected_cash_total: '125.50'
        }]}
      />
    );

    const card = screen.getByText('Caja mostrador').closest('article');
    expect(within(card).getByText(ageLabel)).toBeVisible();
    expect(within(card).getByText(/Este recordatorio se debe a la antigüedad del turno; por sí solo no indica un descuadre/)).toBeVisible();
    if (hours >= 72) {
      expect(within(card).getByText(/Te recomendamos revisar el turno y realizar el corte cuando corresponda/)).toBeVisible();
    }
  });

  it('keeps sessions at the verified current station visible without treating a station as actor identity', () => {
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
    expect(currentStation).toHaveTextContent('Hay 1 turno abierto en esta estación');
    expect(screen.getByText('Otro turno en esta estación').closest('article')).toHaveTextContent('Chrome/Linux');
    expect(screen.getByText('Otra estación').closest('article')).toHaveTextContent('Chrome/Android');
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
    expect(screen.getByText('Otro turno en esta estación').closest('article')).toHaveTextContent('$50.00');
    expect(screen.getByText('Otra estación').closest('article')).toHaveTextContent('$75.00');
    expect(document.querySelectorAll('.business-cash-session')).toHaveLength(3);
  });

  it('preserves the own current turn and an older other-actor turn at the same station', () => {
    const stationId = 'cash_station_device_550e8400-e29b-41d4-a716-446655440000';
    const currentTurn = {
      id: 'current-actor-turn',
      status: 'open',
      actor_key: 'admin:current',
      cash_station_id: stationId,
      responsible_name: 'Responsable actual',
      opened_at: new Date(Date.now() - 73 * 60 * 60 * 1000).toISOString(),
      expected_cash_total: '25'
    };
    const otherActorTurn = {
      id: 'other-actor-turn',
      status: 'open',
      actor_key: 'admin:other',
      cash_station_id: stationId,
      responsible_name: 'Responsable anterior',
      opened_at: new Date(Date.now() - 74 * 60 * 60 * 1000).toISOString(),
      expected_cash_total: '50'
    };
    const onReviewSession = vi.fn();
    render(<CajaBusinessCashSummary
      cajaActual={currentTurn}
      currentStationId={stationId}
      currentStationIdentityVerified
      adminOpenSessions={[otherActorTurn, currentTurn]}
      attentionSessionId="other-actor-turn"
      onReviewSession={onReviewSession}
    />);

    const ownCard = screen.getByText('Mi turno').closest('article');
    const otherCard = screen.getByText('Otro turno en esta estación').closest('article');
    expect(ownCard).toHaveTextContent('Responsable actual');
    expect(ownCard).toHaveTextContent('Turno abierto desde hace 3 días o más');
    expect(otherCard).toHaveTextContent('Responsable anterior');
    expect(otherCard).toHaveClass('business-cash-session--attention-target');
    expect(otherCard).toHaveTextContent('Turno abierto desde hace 3 días o más');
    expect(document.querySelectorAll('.business-cash-session')).toHaveLength(2);
    expect(document.querySelectorAll('[id="cash-session-attention-other-actor-turn"]')).toHaveLength(1);

    fireEvent.click(within(otherCard).getByRole('button', { name: 'Revisar' }));
    expect(onReviewSession).toHaveBeenCalledWith(otherActorTurn);
  });

  it('does not invent a responsible, opening date, or expected amount when fields are absent', () => {
    render(<CajaBusinessCashSummary adminOpenSessions={[{ id: 'cash-unknown', status: 'open' }]} />);

    const card = document.querySelector('.business-cash-session');
    expect(card).toHaveTextContent('ResponsableNo disponible');
    expect(card).toHaveTextContent('Fecha de apertura no disponible');
    expect(card).toHaveTextContent('No disponible');
    expect(card).not.toHaveTextContent('$0.00');
  });

  it('keeps valid, zero, null, empty, and malformed expected amounts separate without dropping sessions', () => {
    const sessions = [
      { id: 'cash-valid', status: 'open', device_name: 'Caja válida', expected_cash_total: '125.50' },
      { id: 'cash-zero', status: 'open', device_name: 'Caja cero', expected_cash_total: '0' },
      { id: 'cash-null', status: 'open', device_name: 'Caja null', expected_cash_total: null },
      { id: 'cash-empty', status: 'open', device_name: 'Caja vacía', expected_cash_total: '' },
      { id: 'cash-malformed', status: 'open', device_name: 'Caja malformada', expected_cash_total: 'dato-invalido' }
    ];
    const onReviewSession = vi.fn();

    render(<CajaBusinessCashSummary adminOpenSessions={sessions} onReviewSession={onReviewSession} />);

    expect(screen.getByText('5 turnos abiertos')).toBeVisible();
    expect(screen.getByText('Caja válida').closest('article')).toHaveTextContent('$125.50');
    expect(screen.getByText('Caja cero').closest('article')).toHaveTextContent('$0.00');
    expect(screen.getByText('Caja null').closest('article')).toHaveTextContent('No disponible');
    expect(screen.getByText('Caja vacía').closest('article')).toHaveTextContent('No disponible');
    const malformedCard = screen.getByText('Caja malformada').closest('article');
    expect(malformedCard).toHaveTextContent('No disponible');
    expect(malformedCard).not.toHaveTextContent('$0.00');

    fireEvent.click(within(malformedCard).getByRole('button', { name: 'Revisar' }));
    expect(onReviewSession).toHaveBeenCalledWith(sessions[4]);
  });

  it('does not present conflicting expected-cash aliases as a confirmed amount', () => {
    render(<CajaBusinessCashSummary adminOpenSessions={[
      { id: 'cash-conflict', status: 'open', expected_cash_total: '7', total_teorico_cloud: '0' }
    ]} />);

    const card = document.querySelector('.business-cash-session');
    expect(card).toHaveTextContent('Datos contradictorios');
    expect(card).not.toHaveTextContent('$7.00');
    expect(card).not.toHaveTextContent('$0.00');
  });

  it('withholds session details when duplicate identities contradict each other', () => {
    render(<CajaBusinessCashSummary
      coverage
      adminOpenSessions={[
        { id: 'duplicate-session', status: 'open', actor_key: 'admin:first', cash_station_id: 'cash_station_device_550e8400-e29b-41d4-a716-446655440000', responsible_name: 'Primera identidad', expected_cash_total: '12' },
        { id: 'duplicate-session', status: 'open', actor_key: 'staff:second', cash_station_id: 'cash_station_device_550e8400-e29b-41d4-a716-446655440000', responsible_name: 'Segunda identidad', expected_cash_total: '12' }
      ]}
    />);

    expect(screen.getByText('Total no disponible')).toBeVisible();
    expect(screen.getByText(/turno quedó oculto por una identidad contradictoria/)).toBeVisible();
    expect(screen.queryByText('Primera identidad')).not.toBeInTheDocument();
    expect(screen.queryByText('Segunda identidad')).not.toBeInTheDocument();
    expect(screen.queryByText('$12.00')).not.toBeInTheDocument();
  });
});
