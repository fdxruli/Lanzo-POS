// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import CajaHistoryList from '../CajaHistoryList';

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

const baseSession = {
  id: 'closed-cash',
  fecha_apertura: '2026-08-14T10:00:00.000Z',
  fecha_cierre: '2026-08-14T11:00:00.000Z',
  estado: 'cerrada',
  responsable_apertura: 'Administradora',
  cloudCash: true
};

describe('CajaHistoryList', () => {
  it.each([
    { estado: 'cerrada' },
    { estado: 'closed' },
    { estado: undefined, status: 'closed' }
  ])('renders a closed session in Spanish without changing the original record (%j)', (state) => {
    const session = Object.freeze({ ...baseSession, ...state, monto_cierre: '100', diferencia: '0',
      detalle_cierre: { total_teorico: '100' } });
    render(<CajaHistoryList historial={[session]} />);
    expect(screen.getByText('Estado: cerrada')).toBeVisible();
    expect(screen.queryByText('Estado: closed')).not.toBeInTheDocument();
    expect(screen.getByText('Efectivo contado: $100.00')).toBeVisible();
    expect(screen.getByText('Diferencia: Caja cuadrada · $0.00')).toBeVisible();
    expect(session.estado).toBe(state.estado);
  });

  it('opens and prints the authorized closed-session receipt without another history request', async () => {
    const print = vi.fn();
    const hadPrint = Object.prototype.hasOwnProperty.call(window, 'print');
    const originalPrint = window.print;
    Object.defineProperty(window, 'print', { configurable: true, writable: true, value: print });
    const readCashHistory = vi.fn();
    try {
      render(<CajaHistoryList historial={[{
        ...baseSession,
        cloudCash: false,
        monto_inicial: '25',
        detalle_cierre: { total_teorico: '125' },
        monto_cierre: '120',
        diferencia: '-5',
        monto_fondo_siguiente_turno: '20',
        comentarios_auditoria: '<conteo> confirmado',
        closingMode: 'normal'
      }]} readCashHistory={readCashHistory} businessName="Negocio de prueba" />);

      fireEvent.click(screen.getByRole('button', { name: 'Ver comprobante del corte de Estación no verificada' }));

      expect(await screen.findByRole('dialog', { name: 'Comprobante de corte' })).toBeVisible();
      expect(screen.getByRole('heading', { name: 'Negocio de prueba' })).toBeVisible();
      expect(screen.getAllByText('Cierre ordinario').length).toBeGreaterThan(0);
      expect(screen.getByText('$125.00')).toBeVisible();
      expect(screen.getByText('Faltante · $5.00')).toBeVisible();
      expect(screen.getByText('<conteo> confirmado')).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Imprimir / guardar PDF' }));
      expect(print).toHaveBeenCalledTimes(1);
      expect(readCashHistory).not.toHaveBeenCalled();
    } finally {
      if (hadPrint) Object.defineProperty(window, 'print', { configurable: true, writable: true, value: originalPrint });
      else delete window.print;
    }
  });

  it('does not offer a receipt for an open session', () => {
    render(<CajaHistoryList historial={[{
      ...baseSession,
      estado: 'abierta',
      fecha_cierre: null
    }]} />);

    expect(screen.queryByRole('button', { name: /ver comprobante/i })).not.toBeInTheDocument();
  });

  it('invalidates an open local receipt when the security scope changes', async () => {
    const session = { ...baseSession, monto_cierre: '100', diferencia: '0' };
    const view = render(<CajaHistoryList historial={[session]} historyPreferenceScope="actor-a" />);
    fireEvent.click(screen.getByRole('button', { name: /ver comprobante/i }));
    expect(await screen.findByRole('dialog', { name: 'Comprobante de corte' })).toBeVisible();

    view.rerender(<CajaHistoryList historial={[session]} historyPreferenceScope="actor-b" />);
    expect(screen.queryByRole('dialog', { name: 'Comprobante de corte' })).not.toBeInTheDocument();
  });

  it('labels a current Cloud record as Cloud confirmed and keeps the lazy query count', async () => {
    const cloudRow = {
      id: 'cloud-close', status: 'closed',
      opened_at: '2026-08-14T10:00:00.000Z', closed_at: '2026-08-14T11:00:00.000Z',
      opening_amount: '20', expected_cash_total: '30', total_teorico_cloud: '30',
      closing_counted_amount: '30', cash_difference: '0', next_shift_fund: '10',
      closing_mode: 'normal', responsible_name: 'Ana', station_name: 'Caja Cloud'
    };
    const readCashHistory = vi.fn().mockResolvedValue({ success: true, cashSessions: [cloudRow] });
    render(<CajaHistoryList historial={[]} isCloudCash readCashHistory={readCashHistory} />);
    fireEvent.click(screen.getByRole('button', { name: 'Consultar historial Cloud' }));
    await waitFor(() => expect(readCashHistory).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: /ver comprobante/i }));

    expect(await screen.findByRole('dialog', { name: 'Comprobante de corte' })).toBeVisible();
    expect(await screen.findByText('Historial Cloud confirmado')).toBeVisible();
    expect(screen.getAllByText('Caja Cloud').length).toBeGreaterThan(0);
    expect(readCashHistory).toHaveBeenCalledTimes(1);
  });

  it('distinguishes local and Cloud history and navigates past 100 cuts', async () => {
    const rows = Array.from({ length: 102 }, (_, index) => ({
      ...baseSession,
      id: `cut-${index}`,
      fecha_cierre: new Date(Date.parse(baseSession.fecha_cierre) + index * 60_000).toISOString(),
      responsable_apertura: `Responsable ${index}`
    }));
    const readCashHistory = vi.fn().mockResolvedValue({ success: true, cashSessions: rows });
    render(<CajaHistoryList historial={rows.slice(0, 50)} isCloudCash readCashHistory={readCashHistory} />);
    expect(screen.getByText(/vista local de los cortes/i)).toBeVisible();
    expect(screen.getByRole('status').closest('.cash-opening-notice')).toHaveClass('cash-opening-notice--warning');
    expect(screen.getByText('Responsable 49')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Consultar historial Cloud' }));
    const cloudStatus = await screen.findByRole('status');
    expect(cloudStatus).toHaveTextContent('Consulta Cloud completa y vigente al momento de la lectura.');
    expect(cloudStatus.textContent.match(/Consulta Cloud completa y vigente al momento de la lectura\./g)).toHaveLength(1);
    expect(cloudStatus.closest('.cash-opening-notice')).not.toHaveClass('cash-opening-notice--warning');
    for (let index = 0; index < 10; index += 1) {
      fireEvent.click(screen.getByRole('button', { name: 'Página siguiente' }));
    }
    expect(screen.getByText('Página 11 de 11')).toBeVisible();
    expect(screen.getByText('Responsable 0')).toBeVisible();
  });

  it('does not present a deferred empty Cloud history as absence of cuts', async () => {
    const readCashHistory = vi.fn().mockResolvedValue({ success: true, cashSessions: [], syncDeferred: true });
    render(<CajaHistoryList historial={[]} isCloudCash readCashHistory={readCashHistory} />);
    fireEvent.click(screen.getByRole('button', { name: 'Consultar historial Cloud' }));
    expect(await screen.findByText('No se pudo confirmar si existen más cortes.')).toBeVisible();
    expect(screen.queryByText('No hay historial de cortes registrados.')).not.toBeInTheDocument();
  });

  it('falls back to local history after a Cloud refresh fails and keeps a visible local-view action', async () => {
    const localRows = [{ ...baseSession, id: 'local-cut', responsable_apertura: 'Corte local' }];
    const cloudRows = [{ ...baseSession, id: 'cloud-cut', responsable_apertura: 'Corte Cloud' }];
    const readCashHistory = vi.fn()
      .mockResolvedValueOnce({ success: true, cashSessions: cloudRows })
      .mockRejectedValueOnce(new Error('Conexión interrumpida'));
    render(<CajaHistoryList historial={localRows} isCloudCash readCashHistory={readCashHistory} />);

    fireEvent.click(screen.getByRole('button', { name: 'Consultar historial Cloud' }));
    expect(await screen.findByText('Corte Cloud')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar historial Cloud' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Cloud no disponible. Se muestra la vista local');
    expect(screen.getByText('Corte local')).toBeVisible();
    expect(screen.queryByText('Corte Cloud')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Ver vista local' }));
    expect(screen.getByText('Corte local')).toBeVisible();
  });

  it('offers the local view after the first Cloud request fails', async () => {
    const localRows = [{ ...baseSession, id: 'local-cut', responsable_apertura: 'Corte local' }];
    const readCashHistory = vi.fn().mockRejectedValue(new Error('Sin conexión'));
    render(<CajaHistoryList historial={localRows} isCloudCash readCashHistory={readCashHistory} />);

    fireEvent.click(screen.getByRole('button', { name: 'Consultar historial Cloud' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Cloud no disponible. Se muestra la vista local');
    expect(screen.getByText('Corte local')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Ver vista local' }));
    expect(screen.getByRole('status')).toHaveTextContent('Vista local de los cortes disponibles (puede estar incompleta).');
  });

  it('keeps partial-coverage messaging on a successful Cloud read', async () => {
    const readCashHistory = vi.fn().mockResolvedValue({
      success: true, cashSessions: [], syncDeferred: true, omittedCount: 2
    });
    render(<CajaHistoryList historial={[]} isCloudCash readCashHistory={readCashHistory} />);

    fireEvent.click(screen.getByRole('button', { name: 'Consultar historial Cloud' }));
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('Consulta Cloud parcial');
    expect(status.textContent.match(/Consulta Cloud parcial/g)).toHaveLength(1);
    expect(status).toHaveTextContent('2 sesiones sin identidad financiera verificable no se muestran.');
    expect(status.closest('.cash-opening-notice')).toHaveClass('cash-opening-notice--warning');
  });

  it('does not let a late Cloud response replace history after the actor scope changes', async () => {
    let resolveRead;
    const readCashHistory = vi.fn(() => new Promise((resolve) => { resolveRead = resolve; }));
    const localRows = [{ ...baseSession, id: 'new-scope-cut', responsable_apertura: 'Corte del actor nuevo' }];
    const view = render(<CajaHistoryList
      historial={[{ ...baseSession, id: 'old-scope-cut', responsable_apertura: 'Corte del actor anterior' }]}
      isCloudCash
      readCashHistory={readCashHistory}
      historyPreferenceScope="license-a|admin|admin:a"
    />);

    fireEvent.click(screen.getByRole('button', { name: 'Consultar historial Cloud' }));
    await waitFor(() => expect(readCashHistory).toHaveBeenCalledTimes(1));
    view.rerender(<CajaHistoryList
      historial={localRows}
      isCloudCash
      readCashHistory={readCashHistory}
      historyPreferenceScope="license-b|staff|staff:b"
    />);
    resolveRead({ success: true, cashSessions: [{ ...baseSession, id: 'stale-cut', responsable_apertura: 'Corte obsoleto' }] });

    expect(await screen.findByText('Corte del actor nuevo')).toBeVisible();
    expect(screen.queryByText('Corte obsoleto')).not.toBeInTheDocument();
    expect(screen.queryByText('Corte del actor anterior')).not.toBeInTheDocument();
  });

  it('does not offer a Cloud query when read only', () => {
    const readCashHistory = vi.fn();
    render(<CajaHistoryList historial={[]} isCloudCash isReadOnly readCashHistory={readCashHistory} />);
    expect(screen.getByRole('button', { name: 'Cloud no disponible' })).toBeDisabled();
    expect(screen.getByText('No hay cortes en la vista local.')).toBeVisible();
    expect(readCashHistory).not.toHaveBeenCalled();
  });

  it('does not query Cloud in Free Local mode', () => {
    const readCashHistory = vi.fn();
    render(<CajaHistoryList historial={[]} readCashHistory={readCashHistory} />);

    expect(readCashHistory).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /historial cloud/i })).not.toBeInTheDocument();
  });

  it('uses an explicit unverified-close mode for the no-count label', () => {
    render(<CajaHistoryList historial={[{
      ...baseSession,
      monto_cierre: null,
      diferencia: null,
      closingMode: 'admin_unverified'
    }]} />);

    expect(screen.getByText('Cierre sin conteo')).toBeVisible();
    expect(screen.getByText('Efectivo contado: No contado')).toBeVisible();
    expect(screen.getByText('Diferencia: Diferencia no determinada')).toBeVisible();
    expect(screen.queryByText('Caja cuadrada')).not.toBeInTheDocument();
  });

  it('leaves a historical closure with unknown mode and missing count unavailable', () => {
    render(<CajaHistoryList historial={[{ ...baseSession, monto_cierre: null, diferencia: null }]} />);

    expect(screen.getByText('Dato no disponible', { selector: '.status-badge' })).toBeVisible();
    expect(screen.getByText('Efectivo contado: Dato no disponible')).toBeVisible();
    expect(screen.getByText('Diferencia: Dato no disponible')).toBeVisible();
  });

  it('marks an invalid closing difference unavailable while retaining a confirmed zero count', () => {
    render(<CajaHistoryList historial={[{
      ...baseSession,
      monto_cierre: '0',
      diferencia: 'invalid',
      closing_mode: 'admin_audited'
    }]} />);

    expect(screen.getByText('Efectivo contado: $0.00')).toBeVisible();
    expect(screen.getByText('Dato no disponible', { selector: '.status-badge' })).toBeVisible();
    expect(screen.getByText('Diferencia: Dato no disponible')).toBeVisible();
  });

  it('keeps zero as a valid audited physical count', () => {
    render(<CajaHistoryList historial={[{
      ...baseSession,
      monto_cierre: '0',
      diferencia: '0',
      detalle_cierre: { total_teorico: '0' },
      closingMode: 'admin_audited'
    }]} />);

    expect(screen.getByText('Caja cuadrada')).toBeVisible();
    expect(screen.getByText('Efectivo contado: $0.00')).toBeVisible();
    const difference = screen.getByText('Diferencia: Caja cuadrada · $0.00');
    expect(difference).toHaveClass('history-difference', 'neutral');
    expect(difference).not.toHaveClass('positive', 'negative');
  });

  it.each([
    ['normal', 'Cierre ordinario'],
    ['admin_audited', 'Cierre administrativo auditado'],
    ['admin_unverified', 'Cierre administrativo sin conteo'],
    [null, 'Modalidad no disponible'],
    [undefined, 'Modalidad no disponible'],
    ['', 'Modalidad no disponible'],
    ['null', 'Modalidad no disponible'],
    ['undefined', 'Modalidad no disponible'],
    [' ADMIN_AUDITED ', 'Cierre administrativo auditado'],
    ['future_contract_value', 'Modalidad no reconocida'],
    ['constructor', 'Modalidad no reconocida'],
    ['__proto__', 'Modalidad no reconocida'],
    ['toString', 'Modalidad no reconocida'],
    [{}, 'Modalidad no disponible']
  ])('shows supported closing mode %s without inferring it from the count', (closingMode, label) => {
    render(<CajaHistoryList historial={[{ ...baseSession, closing_mode: closingMode }]} />);

    fireEvent.click(screen.getByText('Detalles'));
    expect(screen.getByText(label)).toBeVisible();
  });

  it('keeps an explicitly counted zero visible when the closing mode is unknown', () => {
    render(<CajaHistoryList historial={[{
      ...baseSession,
      closing_mode: 'future_contract_value',
      monto_cierre: '0',
      diferencia: '0',
      detalle_cierre: { total_teorico: '0' }
    }]} />);

    fireEvent.click(screen.getByText('Detalles'));
    expect(screen.getByText('Modalidad no reconocida')).toBeVisible();
    expect(screen.getByText('Efectivo contado: $0.00')).toBeVisible();
    expect(screen.getByText('Diferencia: Caja cuadrada · $0.00')).toBeVisible();
  });

  it('shows historical opening and closing timestamps in the business timezone and preserves date-only values', () => {
    render(<CajaHistoryList historial={[{
      ...baseSession,
      fecha_apertura: '2026-12-08T21:58:04.000Z',
      fecha_cierre: '2026-12-09',
      monto_cierre: '10',
      diferencia: '0'
    }]} businessTimezone="America/Merida" />);

    const closeInstant = document.querySelector('.movement-title time');
    expect(closeInstant).toHaveTextContent('09/12/2026');
    expect(closeInstant).toHaveAttribute('datetime', '2026-12-09');
    fireEvent.click(screen.getByText('Detalles'));
    const times = [...document.querySelectorAll('.history-technical-meta time')];
    expect(times.map((time) => time.textContent)).toEqual(['08/12/2026, 15:58:04', '09/12/2026']);
    expect(times[0]).toHaveAttribute('datetime', '2026-12-08T21:58:04.000Z');
    expect(times[1]).toHaveAttribute('datetime', '2026-12-09');
  });

  it('keeps opening confirmation and next-shift fund separate in the session detail', () => {
    render(<CajaHistoryList historial={[{
      ...baseSession,
      monto_inicial: '1000',
      monto_conteo_inicial: '1000',
      monto_fondo_sugerido: 0,
      diferencia_apertura: '1000',
      monto_cierre: '140',
      diferencia: '0',
      monto_fondo_siguiente_turno: '50'
    }]} />);

    fireEvent.click(screen.getByText('Detalles'));
    expect(screen.getByText('Contado al abrir: $1,000.00')).toBeVisible();
    expect(screen.getByText('Fondo de referencia al abrir: $0.00')).toBeVisible();
    expect(screen.getByText('Diferencia de apertura respecto al fondo de referencia: $1,000.00')).toBeVisible();
    expect(screen.getByText('Efectivo contado: $140.00')).toBeVisible();
    expect(screen.getByText('Fondo declarado para el siguiente turno: $50.00')).toBeVisible();
  });

  it.each([
    ['one-cent shortage', '-0.01', '99.99', 'Faltante · $0.01', 'negative'],
    ['fifty-cent shortage', '-0.50', '99.50', 'Faltante · $0.50', 'negative'],
    ['one-cent surplus', '0.01', '100.01', 'Sobrante · $0.01', 'positive'],
    ['fifty-cent surplus', '0.50', '100.50', 'Sobrante · $0.50', 'positive']
  ])('flags a %s as a real discrepancy', (_label, difference, counted, formattedDifference, tone) => {
    render(<CajaHistoryList historial={[{
      ...baseSession,
      monto_cierre: counted,
      diferencia: difference,
      closingMode: 'admin_audited'
    }]} />);

    expect(screen.getByText(formattedDifference.startsWith('Faltante') ? 'Faltante' : 'Sobrante')).toBeVisible();
    expect(screen.getByText(`Diferencia: ${formattedDifference}`)).toHaveClass('history-difference', tone);
  });

  it('keeps real positive and negative differences toned by direction', () => {
    const { rerender } = render(<CajaHistoryList historial={[{
      ...baseSession,
      id: 'positive-difference',
      monto_cierre: '102',
      diferencia: '2',
      closingMode: 'admin_audited'
    }]} />);

    expect(screen.getByText('Sobrante')).toBeVisible();
    expect(screen.getByText('Diferencia: Sobrante · $2.00')).toHaveClass('history-difference', 'positive');

    rerender(<CajaHistoryList historial={[{
      ...baseSession,
      id: 'negative-difference',
      monto_cierre: '98',
      diferencia: '-2',
      closingMode: 'admin_audited'
    }]} />);

    expect(screen.getByText('Faltante')).toBeVisible();
    expect(screen.getByText('Diferencia: Faltante · $2.00')).toHaveClass('history-difference', 'negative');
  });

  it('sorts available Cloud sessions by close time before pagination, with a deterministic ID tie-break', async () => {
    const rows = Array.from({ length: 11 }, (_, index) => ({
      ...baseSession,
      id: `cut-${String(index).padStart(2, '0')}`,
      fecha_apertura: new Date(Date.parse(baseSession.fecha_apertura) + (10 - index) * 60_000).toISOString(),
      fecha_cierre: new Date(Date.parse(baseSession.fecha_cierre) + index * 60_000).toISOString(),
      responsable_apertura: `Responsable ${index}`
    }));
    const readCashHistory = vi.fn().mockResolvedValue({ success: true, cashSessions: rows });
    render(<CajaHistoryList historial={[]} isCloudCash readCashHistory={readCashHistory} />);

    fireEvent.click(screen.getByRole('button', { name: 'Consultar historial Cloud' }));
    await waitFor(() => expect(readCashHistory).toHaveBeenCalledTimes(1));
    expect(screen.getByText('Responsable 10')).toBeVisible();
    expect(screen.queryByText('Responsable 0')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Página siguiente' }));
    expect(screen.getByText('Responsable 0')).toBeVisible();

    const tied = [
      { ...baseSession, id: 'cut-z', responsable_apertura: 'Zeta' },
      { ...baseSession, id: 'cut-a', responsable_apertura: 'Alfa' }
    ];
    const tiedView = render(<CajaHistoryList historial={tied} itemsPerPage={2} />);
    const rowsInOrder = [...tiedView.container.querySelectorAll('.history-item')].map((row) => row.textContent);
    expect(rowsInOrder[0]).toContain('Alfa');
    expect(rowsInOrder[1]).toContain('Zeta');
  });

  it('replaces a repeated Cloud query instead of appending another copy of the same cuts', async () => {
    const rows = Array.from({ length: 5 }, (_, index) => ({
      ...baseSession, id: `unique-cut-${index}`, responsable_apertura: `Responsable ${index}`
    }));
    const readCashHistory = vi.fn().mockResolvedValue({ success: true, cashSessions: rows });
    const view = render(<CajaHistoryList historial={rows} isCloudCash readCashHistory={readCashHistory} />);

    fireEvent.click(screen.getByRole('button', { name: 'Consultar historial Cloud' }));
    await waitFor(() => expect(readCashHistory).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar historial Cloud' }));
    await waitFor(() => expect(readCashHistory).toHaveBeenCalledTimes(2));

    expect(readCashHistory).toHaveBeenCalledTimes(2);
    expect(view.container.querySelectorAll('.history-item')).toHaveLength(5);
  });

  it('restores only the Cloud source preference for the same actor scope without storing history rows', async () => {
    const scope = JSON.stringify(['license-a', 'admin', 'admin:a']);
    const localRows = [{ ...baseSession, id: 'local-cut', responsable_apertura: 'Local' }];
    const cloudRows = [{ ...baseSession, id: 'cloud-cut', responsable_apertura: 'Cloud' }];
    const readCashHistory = vi.fn().mockResolvedValue({ success: true, cashSessions: cloudRows });
    const firstView = render(
      <CajaHistoryList historial={localRows} isCloudCash readCashHistory={readCashHistory} historyPreferenceScope={scope} />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Consultar historial Cloud' }));
    await waitFor(() => expect(readCashHistory).toHaveBeenCalledTimes(1));
    const storedPreference = sessionStorage.getItem('lanzo:caja-history-source:v1');
    expect(storedPreference).toContain('"source":"cloud"');
    expect(storedPreference).not.toContain('license-a');
    expect(storedPreference).not.toContain('admin:a');
    expect(storedPreference).not.toContain('cloud-cut');
    firstView.unmount();

    render(
      <CajaHistoryList historial={localRows} isCloudCash readCashHistory={readCashHistory} historyPreferenceScope={scope} />
    );
    await waitFor(() => expect(readCashHistory).toHaveBeenCalledTimes(2));
    expect(screen.getByText('Cloud')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Ver vista local' }));
    expect(screen.getByText('Local')).toBeVisible();
    expect(sessionStorage.getItem('lanzo:caja-history-source:v1')).toBeNull();
  });

  it('restores the Cloud history preference after navigating away and returning with the same verified scope', async () => {
    const scope = JSON.stringify(['license-a', 'admin', 'admin:a', 'actor-a']);
    const readCashHistory = vi.fn().mockResolvedValue({
      success: true,
      cashSessions: [{ ...baseSession, id: 'cloud-cut', responsable_apertura: 'Cloud' }]
    });
    function CajaRoute() {
      const navigate = useNavigate();
      return (
        <>
          <CajaHistoryList
            historial={[{ ...baseSession, id: 'local-cut', responsable_apertura: 'Local' }]}
            isCloudCash
            readCashHistory={readCashHistory}
            historyPreferenceScope={scope}
          />
          <button type="button" onClick={() => navigate('/configuracion')}>Abrir Configuración</button>
        </>
      );
    }
    function SettingsRoute() {
      const navigate = useNavigate();
      return <button type="button" onClick={() => navigate('/caja')}>Volver a Caja</button>;
    }

    render(
      <MemoryRouter initialEntries={['/caja']}>
        <Routes>
          <Route path="/caja" element={<CajaRoute />} />
          <Route path="/configuracion" element={<SettingsRoute />} />
        </Routes>
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Consultar historial Cloud' }));
    expect(await screen.findByText('Cloud')).toBeVisible();
    expect(readCashHistory).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Abrir Configuración' }));
    fireEvent.click(screen.getByRole('button', { name: 'Volver a Caja' }));

    expect(await screen.findByText('Cloud')).toBeVisible();
    expect(readCashHistory).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('status')).toHaveTextContent('Consulta Cloud completa y vigente');
    expect(sessionStorage.getItem('lanzo:caja-history-source:v1')).not.toContain('cloud-cut');
  });

  it('does not restore a Cloud source preference for a different actor scope', async () => {
    const readCashHistory = vi.fn();
    sessionStorage.setItem('lanzo:caja-history-source:v1', JSON.stringify({
      version: 1, scopeHash: 'another-scope', source: 'cloud'
    }));

    render(<CajaHistoryList
      historial={[]}
      isCloudCash
      readCashHistory={readCashHistory}
      historyPreferenceScope={JSON.stringify(['license-a', 'staff', 'staff:b'])}
    />);

    expect(readCashHistory).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Consultar historial Cloud' })).toBeEnabled();
  });

  it('shows a safe station label without exposing technical identifiers', () => {
    render(<CajaHistoryList historial={[{
      ...baseSession,
      opening_device_name: 'Caja mostrador',
      staffUserId: 'staff-123456789',
      actorKey: 'staff:traceable'
    }]} />);

    expect(screen.getByText('Estación: Caja mostrador')).toBeVisible();
    expect(screen.queryByText('Actor: staff:traceable')).not.toBeInTheDocument();
    expect(screen.queryByText('Staff ID: staff-12')).not.toBeInTheDocument();
    expect(screen.getByText('Detalles')).toBeVisible();
    fireEvent.click(screen.getByText('Detalles'));
    expect(screen.queryByText('staff-123456789')).not.toBeInTheDocument();
    expect(screen.queryByText('staff:traceable')).not.toBeInTheDocument();
  });
});

describe('closed movement selection', () => {
  const sessions = [baseSession, { ...baseSession, id: 'older', fecha_cierre: '2025-01-01T12:00:00Z' }];
  const movement = concepto => ({ id: concepto, concepto, tipo: 'salida', monto: '25' });

  it('isolates late A → B → A reads and replaces failed requests on retry', async () => {
    const pending = [];
    const read = vi.fn(id => id ? new Promise((resolve, reject) => pending.push({ resolve, reject })) : sessions);
    render(<CajaHistoryList movementMode isCloudCash isReadOnly readClosedMovements={read} />);
    expect(screen.getByText(/Consulta parcial/)).toBeVisible();
    const selector = await screen.findByRole('combobox', { name: /Turno cerrado/ });
    await waitFor(() => expect(pending).toHaveLength(1));
    fireEvent.change(selector, { target: { value: 'older' } });
    await waitFor(() => expect(pending).toHaveLength(2));
    fireEvent.change(selector, { target: { value: baseSession.id } });
    await waitFor(() => expect(pending).toHaveLength(3));
    pending[2].reject(new Error());
    fireEvent.click(await screen.findByText('Reintentar'));
    await waitFor(() => expect(pending).toHaveLength(4));
    pending[3].resolve([movement('vigente')]);
    pending[0].resolve([movement('obsoleto')]);
    pending[1].resolve([movement('ajeno')]);
    expect(await screen.findByText(/vigente/)).toBeVisible();
    expect(screen.queryByText(/obsoleto|ajeno/)).toBeNull();
  });

  it('clears local detail on Cloud selection and reports truncated results', async () => {
    const read = vi.fn(id => id ? [] : sessions);
    const cloud = vi.fn(async () => ({ success: true, truncated: true,
      cashSessions: [{ ...baseSession, historyMovements: [movement('Nube')] }] }));
    render(<CajaHistoryList movementMode isCloudCash readClosedMovements={read} readCashHistory={cloud} />);
    expect(await screen.findByText('No se pudo confirmar si este turno tiene movimientos. La consulta es parcial.')).toBeVisible();
    fireEvent.click(screen.getByText('Consultar historial Cloud'));
    expect(await screen.findByText(/Consulta Cloud parcial/)).toBeVisible();
    expect(screen.getByText(/Nube/)).toBeVisible();
    expect(cloud).toHaveBeenCalledWith({ includeMovements: true });
  });

  it('shows local station omissions beside the authorized movement detail', async () => {
    const sessions = [baseSession];
    const read = vi.fn(id => id
      ? { movements: [movement('Local autorizado')], historyCoverage: {
        complete: false, source: 'local_projection', omittedCount: 2,
        message: '2 registros no se muestran porque falta identidad de estación verificable.'
      } }
      : sessions);
    render(<CajaHistoryList movementMode readClosedMovements={read} />);
    expect(await screen.findByText('Local autorizado')).toBeVisible();
    expect(screen.getByText('2 registros no se muestran porque falta identidad de estación verificable.')).toBeVisible();
  });

  it('propagates partial session-selector coverage into a partial empty movement state', async () => {
    const read = vi.fn(id => id
      ? { movements: [], historyCoverage: { complete: false, omittedCount: 1,
        message: '1 movimiento histórico se omitió por falta de identidad verificable.' } }
      : { sessions, historyCoverage: { complete: false, omittedCount: 1,
        message: '1 sesión histórica se omitió por identidad contradictoria o incompleta.' } });
    render(<CajaHistoryList movementMode readClosedMovements={read} />);

    expect(await screen.findByText('1 movimiento histórico se omitió por falta de identidad verificable.')).toBeVisible();
    expect(screen.getByText('No se pudo confirmar si este turno tiene movimientos. La consulta es parcial.')).toBeVisible();
    expect(screen.getByRole('combobox', { name: /Turno cerrado/ })).toBeVisible();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('does not claim a partial empty movement snapshot proves an empty turn', async () => {
    const cloud = vi.fn(async () => ({ success: true, truncated: true,
      cashSessions: [{ ...baseSession, historyMovements: [] }] }));
    render(<CajaHistoryList movementMode isCloudCash readCashHistory={cloud} />);
    fireEvent.click(screen.getByRole('button', { name: 'Consultar historial Cloud' }));
    await waitFor(() => expect(cloud).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('No se pudo confirmar si este turno tiene movimientos. La consulta es parcial.')).toBeVisible();
    expect(screen.queryByText('No hay movimientos registrados.')).not.toBeInTheDocument();
  });

  it('only calls a Cloud turn empty when the movement snapshot is complete', async () => {
    const cloud = vi.fn(async () => ({ success: true,
      cashSessions: [{ ...baseSession, historyMovements: [] }],
      historyCoverage: { complete: true, truncated: false, syncDeferred: false, omittedCount: 0 } }));
    render(<CajaHistoryList movementMode isCloudCash readCashHistory={cloud} />);
    fireEvent.click(screen.getByRole('button', { name: 'Consultar historial Cloud' }));
    expect(await screen.findByText('No hay movimientos registrados.')).toBeVisible();
    expect(screen.queryByText('No se pudo confirmar si este turno tiene movimientos. La consulta es parcial.')).not.toBeInTheDocument();
  });

  it('shows returned Cloud movements with an explicit partial coverage notice', async () => {
    const cloud = vi.fn(async () => ({ success: true, syncDeferred: true,
      cashSessions: [{ ...baseSession, historyMovements: [{ id: 'one', tipo: 'salida', monto: '25', concepto: 'Retiro parcial' }] }] }));
    render(<CajaHistoryList movementMode isCloudCash readCashHistory={cloud} />);
    fireEvent.click(screen.getByRole('button', { name: 'Consultar historial Cloud' }));
    expect(await screen.findByText(/Consulta parcial/)).toBeVisible();
    expect(screen.getByText('Retiro parcial')).toBeVisible();
    expect(screen.queryByText('No hay movimientos registrados.')).not.toBeInTheDocument();
  });

  it('uses receipt reconciliation for the History card when persisted difference conflicts with counted and expected cash', async () => {
    const session = {
      ...baseSession,
      status: 'closed',
      expected_cash_total: '100',
      detalle_cierre: { total_teorico: '100' },
      monto_cierre: '90',
      diferencia: '0',
      closing_mode: 'admin_audited'
    };
    render(<CajaHistoryList historial={[session]} />);

    expect(screen.queryByText('Caja cuadrada')).not.toBeInTheDocument();
    expect(screen.getByText('Diferencia: Dato contradictorio')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /Ver comprobante/ }));

    const dialog = await screen.findByRole('dialog', { name: 'Revisión del cierre' });
    expect(dialog).toHaveTextContent('Dato contradictorio');
    expect(dialog).toHaveTextContent('Datos contradictorios; cierre no confirmado');
    expect(dialog).not.toHaveTextContent('Caja cuadrada · $0.00');
  });

  it('passes global and selected-turn partial Cloud coverage to the receipt and print view', async () => {
    const session = {
      ...baseSession,
      status: 'closed',
      expected_cash_total: '100',
      monto_cierre: '100',
      diferencia: '0',
      closing_mode: 'normal',
      historyCoverage: { complete: false, truncated: true, syncDeferred: true, omittedCount: 2 }
    };
    const readCashHistory = vi.fn().mockResolvedValue({
      success: true,
      source: 'cloud',
      cashSessions: [session],
      historyCoverage: { complete: true, truncated: false, syncDeferred: false, omittedCount: 1 }
    });
    render(<CajaHistoryList historial={[]} isCloudCash readCashHistory={readCashHistory} />);
    fireEvent.click(screen.getByRole('button', { name: 'Consultar historial Cloud' }));
    await screen.findByText('Diferencia: Caja cuadrada · $0.00');
    fireEvent.click(screen.getByRole('button', { name: /Ver comprobante/ }));

    const dialog = await screen.findByRole('dialog', { name: 'Comprobante de corte' });
    expect(dialog).toHaveTextContent('Caja Cloud');
    expect(dialog).toHaveTextContent('Consulta Cloud parcial; cobertura incompleta');
    expect(dialog).toHaveTextContent('Se omitieron 2 registros.');
    const printRoot = document.querySelector('#cash-close-receipt-print-root');
    expect(printRoot).toHaveTextContent('Consulta Cloud parcial; cobertura incompleta');
    expect(printRoot).toHaveTextContent('Se omitieron 2 registros.');
    expect(dialog).not.toHaveTextContent('Consulta Cloud actual verificada');
  });

  it('keeps a complete Cloud History receipt free of partial-coverage warnings', async () => {
    const readCashHistory = vi.fn().mockResolvedValue({
      success: true,
      source: 'cloud',
      cashSessions: [{ ...baseSession, status: 'closed', expected_cash_total: '100', monto_cierre: '100', diferencia: '0' }],
      historyCoverage: { complete: true, truncated: false, syncDeferred: false, omittedCount: 0 }
    });
    render(<CajaHistoryList historial={[]} isCloudCash readCashHistory={readCashHistory} />);
    fireEvent.click(screen.getByRole('button', { name: 'Consultar historial Cloud' }));
    await screen.findByText('Diferencia: Caja cuadrada · $0.00');
    fireEvent.click(screen.getByRole('button', { name: /Ver comprobante/ }));

    const dialog = await screen.findByRole('dialog', { name: 'Comprobante de corte' });
    expect(dialog).toHaveTextContent('Corte confirmado en Cloud');
    expect(dialog).not.toHaveTextContent('consulta Cloud fue parcial');
  });
});
