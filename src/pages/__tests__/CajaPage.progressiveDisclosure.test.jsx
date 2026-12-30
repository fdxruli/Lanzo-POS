// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fx = vi.hoisted(() => ({
  hook: null, business: false, audit: vi.fn(), retry: vi.fn(), modals: [], message: vi.fn(),
  cashAge: { level: 'normal', label: 'Abierta hace 1 h' }
}));

vi.mock('../../services/auth/actorRuntimeController', async (importOriginal) => ({
  ...await importOriginal(),
  actorRuntimeController: {
    subscribe: () => () => {},
    getState: () => ({
      generation: 1, status: 'granted', actorType: fx.hook?.cashActor?.isStaff ? 'staff' : 'admin',
      actorKey: fx.hook?.cashActor?.actorKey
    }),
    capture: () => { throw new Error('No financial handle in navigation fixture'); }
  }
}));
vi.mock('../../hooks/useCaja', () => ({ useCaja: () => fx.hook }));
vi.mock('../../hooks/useModal', () => ({
  useModal: () => {
    const modalRef = React.useRef(null);
    if (!modalRef.current) {
      modalRef.current = {
        isOpen: false,
        open: vi.fn(() => setIsOpen(true)),
        close: vi.fn(() => setIsOpen(false))
      };
      fx.modals.push(modalRef.current);
    }
    const [isOpen, setIsOpen] = React.useState(false);
    modalRef.current.isOpen = isOpen;
    return modalRef.current;
  }
}));
vi.mock('../../hooks/useRecentActivity', () => ({ useRecentActivity: () => ({ lastActivity: null, isActive: true }) }));
vi.mock('../../store/useAppStore', () => ({
  useAppStore: (selector) => selector({
    isBackupLoading: false, setBackupLoading: vi.fn(), isDriveConnected: false,
    needsDriveReauth: false, markDriveNeedsReauth: vi.fn()
  })
}));
vi.mock('../../services/utils', () => ({ showConfirmModal: vi.fn(), showMessageModal: (...args) => fx.message(...args) }));
vi.mock('../../services/dataTransfer', () => ({
  downloadBackupSmart: vi.fn(), BACKUP_ABORT_REASON: 'aborted', BACKUP_WARNING_BLOB_PERF: 'blob'
}));
vi.mock('../../services/backup/backupManager', () => ({ backupManager: { backup: vi.fn() } }));
vi.mock('../../services/auth/useSettingsAccess', () => ({
  useSettingsAccess: () => ({ canAccessSection: () => false })
}));
vi.mock('../../services/googleDriveService', () => ({ uploadBackup: vi.fn() }));
vi.mock('../../services/Logger', () => ({ default: { error: vi.fn(), warn: vi.fn(), log: vi.fn() } }));
vi.mock('../../services/cash/businessCashSummary', () => ({
  canShowBusinessCashSummary: ({ isCloudCash, isReadOnly }) => Boolean(fx.business && isCloudCash && !isReadOnly),
  getCashSessionAge: () => fx.cashAge,
  getCashSessionStationLabel: () => 'Estación principal',
  isOpenBusinessCashSession: () => false
}));
vi.mock('../../services/cash/cashSessionAgeAttention', () => ({
  getCashSessionAttentionDomId: (id) => 'cash-session-attention-' + String(id),
  getCashSessionAttentionTargetId: (session) => session?.id || null,
  getNextCashSessionAgeTransitionAt: () => null
}));
vi.mock('../../services/cash/cashDeviceLabel', () => ({ buildLegacyCashAdoptionConfirmation: () => '' }));
vi.mock('../../components/common/AuditModal', () => ({
  default: ({ show, onClose }) => show ? (
    <div role="dialog" aria-label="Corte de caja del propietario">
      Corte
      <button type="button" onClick={onClose}>Cerrar corte</button>
    </div>
  ) : null
}));
vi.mock('../../components/caja/modals', () => ({
  EditInitialModal: () => null,
  CashAdjustmentModal: ({ show, onClose }) => show ? (
    <div role="dialog" aria-label="Ajuste de caja"><button type="button" onClick={onClose}>Cerrar ajuste</button></div>
  ) : null,
  CashEntryModal: ({ show, onClose }) => show ? (
    <div role="dialog" aria-label="Registrar entrada"><button type="button" onClick={onClose}>Cerrar entrada</button></div>
  ) : null,
  CashExitModal: ({ show, onClose }) => show ? (
    <div role="dialog" aria-label="Registrar salida"><button type="button" onClick={onClose}>Cerrar salida</button></div>
  ) : null,
  ResumenEstadisticoModal: () => null
}));
vi.mock('../../components/caja/sections', () => ({
  CajaSectionTabs: ({ sections, activeSection, onChange }) => (
    <div role="tablist">{sections.map((section) => (
      <button key={section.id} type="button" role="tab" aria-selected={activeSection === section.id} onClick={() => onChange(section.id)}>
        {section.label}
      </button>
    ))}</div>
  ),
  CajaStatusCard: () => <div data-testid="turno-status">Efectivo teorico de mi caja</div>,
  CajaActionsCard: ({ onCorte, onEntrada, onSalida, onAjuste, isReadOnly, readOnlyMessage, showReadOnlyNotice }) => (
    <div data-testid="turno-actions">
      {isReadOnly && showReadOnlyNotice && <div role="alert">{readOnlyMessage}</div>}
      <button type="button" onClick={onCorte} disabled={isReadOnly}>Corte de caja</button>
      <button type="button" onClick={onEntrada} disabled={isReadOnly}>Entrada</button>
      <button type="button" onClick={onSalida} disabled={isReadOnly}>Salida</button>
      <button type="button" onClick={onAjuste} disabled={isReadOnly}>Ajuste de caja</button>
    </div>
  ),
  CajaMovementsList: () => {
    const [value, setValue] = React.useState('');
    return <div data-testid="movements-list"><input aria-label="Buscar movimientos" value={value} onChange={(e) => setValue(e.target.value)} /></div>;
  },
  CajaHistoryList: () => {
    const [page, setPage] = React.useState(1);
    return <section id="caja-history-container" aria-label="Historial de cortes"><div data-testid="history-list"><span>Historial pagina {page}</span><button type="button" onClick={() => setPage(2)} disabled={page === 2}>Siguiente</button></div></section>;
  },
  CajaBusinessCashSummary: ({ attentionSessionId }) => (
    <div data-testid="business-summary" data-attention-session-id={attentionSessionId || ''}>
      Efectivo del negocio
    </div>
  ),
  CajaStaffAuditPanel: ({ listCashSessionsForAudit, isReadOnly }) => {
    React.useEffect(() => { listCashSessionsForAudit(); }, [listCashSessionsForAudit]);
    return <div data-testid="staff-audit" data-read-only={String(Boolean(isReadOnly))}>
      <button type="button" onClick={listCashSessionsForAudit}>Actualizar</button>
    </div>;
  },
  CajaAdminCashAuditModal: () => null,
  CajaOpeningPanel: ({ isReadOnly, onOpen }) => (
    <div data-testid="cash-opening-panel">
      Apertura de turno
      <button type="button" onClick={onOpen} disabled={isReadOnly}>Confirmar y abrir turno</button>
    </div>
  ),
  CajaLegacyCashTransition: () => null, CajaPostDowngradeReconciliationPanel: () => null,
  FinancialDiagnosticsPanel: () => null
}));
vi.mock('../../components/caja/sections/CajaStaffAuditPanel.jsx', () => ({
  default: function StaffAuditPanelMock({ listCashSessionsForAudit, isReadOnly }) {
    React.useEffect(() => { listCashSessionsForAudit(); }, [listCashSessionsForAudit]);
    return <div data-testid="staff-audit" data-read-only={String(Boolean(isReadOnly))}>
      <button type="button" onClick={listCashSessionsForAudit}>Actualizar</button>
    </div>;
  }
}));
vi.mock('../../components/caja/sections/CajaBusinessCashSummary.jsx', () => ({
  default: ({ attentionSessionId }) => (
    <div data-testid="business-summary" data-attention-session-id={attentionSessionId || ''}>
      Efectivo del negocio
    </div>
  )
}));

import CajaPage from '../CajaPage';

const renderCajaPage = (initialEntry = '/caja') => render(
  <MemoryRouter initialEntries={[initialEntry]}>
    <CajaPage />
  </MemoryRouter>
);

const makeState = ({
  actorKey = 'local:default', isStaff = false, isCloudCash = false, isCloudCashReadOnly = false,
  networkUnavailable = false, stateKnown = true, estadoCaja = 'open', cajaActual
} = {}) => ({
  cajaActual: cajaActual === undefined ? { id: 'cash-own', actor_key: actorKey, estado: 'abierta', monto_inicial: '100' } : cajaActual,
  historialCajas: [], movimientosCaja: [], isLoading: false, estadoCaja,
  aperturaPendiente: null, error: null, totalesTurno: { ventasContado: '0', abonosFiado: '0' },
  isCloudCash, isCloudCashReadOnly, networkUnavailable, stateKnown,
  isRetrying: false, reintentarVerificacion: fx.retry,
  adminContextCurrent: true,
  cashActor: { actorKey, isStaff, responsibleName: 'Responsable A' },
  adminCashSessions: [], legacyAdminCashSessions: [], listCashSessionsForAudit: fx.audit,
  getCashSessionDetailForAudit: vi.fn(), cerrarCajaAdministrativamente: vi.fn(),
  adoptarCajaLegacy: vi.fn(), abrirCaja: vi.fn(), ajustarMontoInicial: vi.fn(),
  realizarAuditoriaYCerrar: vi.fn(), registrarMovimiento: vi.fn(),
  calcularTotalTeorico: vi.fn().mockResolvedValue('100'), registrarAjusteCaja: vi.fn(),
  sincronizarEstadoCaja: vi.fn(), obtenerResumenEstadistico: vi.fn(), descargarReporteCaja: vi.fn(),
  verificarExcesoLiquidez: vi.fn().mockResolvedValue(false), CAJA_CONFIG: { MAX_CASH_THRESHOLD: 50000 }
});

const clickTab = (name) => fireEvent.click(screen.getByRole('tab', { name }));
const tabLabels = () => screen.getAllByRole('tab').map((tab) => tab.textContent);

beforeEach(() => {
  cleanup(); fx.business = false; fx.audit = vi.fn(); fx.retry.mockClear(); fx.modals = []; fx.message.mockClear();
  fx.cashAge = { level: 'normal', label: 'Abierta hace 1 h' };
  fx.hook = makeState();
});
afterEach(cleanup);

describe('CajaPage progressive disclosure', () => {
  it('keeps the opening flow in Turno and makes History available without implying an active session', () => {
    fx.hook = makeState({ estadoCaja: 'needs_opening', cajaActual: null });
    renderCajaPage();

    const pageHeading = screen.getByRole('heading', { level: 1, name: 'Caja' });
    expect(pageHeading).toHaveClass('caja-page__title');
    expect(pageHeading).toHaveAttribute('tabindex', '-1');
    expect(screen.queryByText('Requiere apertura')).not.toBeInTheDocument();
    expect(tabLabels()).toEqual(['Turno', 'Movimientos', 'Historial']);
    expect(screen.getByTestId('cash-opening-panel')).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Movimientos' })).toBeVisible();
    expect(screen.queryByTestId('history-list')).not.toBeInTheDocument();

    clickTab('Historial');
    expect(screen.getByTestId('history-list')).toBeVisible();
    clickTab('Turno');
    expect(screen.getByTestId('cash-opening-panel')).toBeVisible();
  });

  it('keeps closed-state Negocio behind the existing business visibility check', async () => {
    fx.business = true;
    fx.hook = makeState({ estadoCaja: 'needs_opening', cajaActual: null, isCloudCash: true, actorKey: 'admin:one' });
    renderCajaPage();

    expect(tabLabels()).toEqual(['Turno', 'Movimientos', 'Historial', 'Negocio']);
    expect(screen.queryByTestId('business-summary')).not.toBeInTheDocument();
    clickTab('Negocio');
    expect(await screen.findByTestId('business-summary')).toBeVisible();
    expect(screen.queryByTestId('staff-audit')).not.toBeInTheDocument();
    expect(fx.audit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Auditoría de cajas'));
    await waitFor(() => expect(screen.getByTestId('staff-audit')).toBeVisible());
    expect(screen.getByTestId('staff-audit')).toHaveAttribute('data-read-only', 'false');
    expect(fx.audit).toHaveBeenCalledTimes(1);
  });

  it('keeps authorized Cloud audit available in read-only closed Caja and loads it only after opening the section', async () => {
    fx.business = true;
    fx.hook = makeState({
      estadoCaja: 'needs_opening', cajaActual: null, isCloudCash: true,
      isCloudCashReadOnly: true, actorKey: 'admin:readonly'
    });
    renderCajaPage();

    expect(screen.getByText('Solo consulta')).toBeVisible();
    expect(tabLabels()).toEqual(['Turno', 'Movimientos', 'Historial', 'Auditoría']);
    expect(screen.queryByRole('tab', { name: 'Negocio' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirmar y abrir turno' })).toBeDisabled();
    expect(screen.queryByTestId('staff-audit')).not.toBeInTheDocument();
    expect(fx.audit).not.toHaveBeenCalled();

    clickTab('Auditoría');
    await waitFor(() => expect(screen.getByTestId('staff-audit')).toBeVisible());
    expect(screen.getByTestId('staff-audit')).toHaveAttribute('data-read-only', 'true');
    expect(fx.audit).toHaveBeenCalledTimes(1);
  });

  it('does not expose closed-state business or administrative audit sections to staff', () => {
    fx.business = true;
    fx.hook = makeState({
      estadoCaja: 'needs_opening', cajaActual: null, isCloudCash: true,
      isCloudCashReadOnly: true, isStaff: true, actorKey: 'staff:readonly'
    });
    renderCajaPage();

    expect(tabLabels()).toEqual(['Turno', 'Movimientos', 'Historial']);
    expect(screen.queryByRole('tab', { name: 'Negocio' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Auditoría' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('staff-audit')).not.toBeInTheDocument();
    expect(fx.audit).not.toHaveBeenCalled();
  });

  it('labels an unverified opening state as verification pending', () => {
    fx.hook = makeState({
      estadoCaja: 'needs_opening', cajaActual: null, networkUnavailable: false, stateKnown: false
    });
    renderCajaPage();

    expect(screen.getByText('Verificación pendiente')).toBeVisible();
  });

  it('keeps an unknown opening state visibly pending until verification succeeds', () => {
    fx.hook = makeState({
      estadoCaja: 'needs_opening', cajaActual: null, networkUnavailable: false, stateKnown: null
    });
    renderCajaPage();

    expect(screen.getByText('Verificación pendiente')).toBeVisible();
    expect(screen.queryByText('Requiere apertura')).not.toBeInTheDocument();
  });

  it('keeps financial protection without exposing section navigation', () => {
    fx.hook = makeState({ estadoCaja: 'financial_blocked', cajaActual: null });
    renderCajaPage();

    expect(screen.getByRole('heading', { level: 1, name: 'Caja' })).toBeVisible();
    expect(screen.getByText('Operaciones protegidas')).toBeVisible();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Movimientos' })).not.toBeInTheDocument();
  });

  it.each([
    ['local', { isCloudCash: false }],
    ['cloud staff', { isCloudCash: true, isStaff: true, actorKey: 'staff:one' }]
  ])('shows %s tabs without Negocio', async (_name, state) => {
    fx.hook = makeState(state); renderCajaPage();
    await waitFor(() => expect(tabLabels()).toEqual(['Turno', 'Movimientos', 'Historial']));
    expect(screen.getByRole('tab', { name: 'Turno' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: 'Negocio' })).not.toBeInTheDocument();
  });

  it('shows Negocio for a cloud Admin with business visibility and lazy-mounts content', async () => {
    fx.business = true; fx.hook = makeState({ isCloudCash: true, actorKey: 'admin:one' });
    renderCajaPage();
    expect(tabLabels()).toEqual(['Turno', 'Movimientos', 'Historial', 'Negocio']);
    expect(screen.queryByTestId('business-summary')).not.toBeInTheDocument();
    clickTab('Negocio');
    expect(await screen.findByTestId('business-summary')).toBeVisible();
    expect(screen.queryByTestId('staff-audit')).not.toBeInTheDocument();
    expect(fx.audit).not.toHaveBeenCalled();
  });

  it('opens Caja on Negocio when an old-session attention link is followed', async () => {
    fx.business = true;
    fx.hook = makeState({ isCloudCash: true, actorKey: 'admin:one' });
    render(
      <MemoryRouter initialEntries={[{
        pathname: '/caja',
        state: { cashSessionAttention: { section: 'negocio', sessionId: 'cash-old' } }
      }]}>
        <CajaPage />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: 'Negocio' })).toHaveAttribute('aria-selected', 'true');
    });
    expect(await screen.findByTestId('business-summary')).toBeVisible();
    expect(screen.getByTestId('business-summary')).toHaveAttribute('data-attention-session-id', 'cash-old');
  });

  it('keeps movement filters and history page alive between section changes', () => {
    renderCajaPage();
    expect(screen.queryByTestId('movements-list')).not.toBeInTheDocument();
    expect(screen.queryByTestId('history-list')).not.toBeInTheDocument();
    clickTab('Movimientos');
    fireEvent.change(screen.getByRole('textbox', { name: 'Buscar movimientos' }), { target: { value: 'EC-1' } });
    clickTab('Turno'); clickTab('Movimientos');
    expect(screen.getByRole('textbox', { name: 'Buscar movimientos' })).toHaveValue('EC-1');
    clickTab('Historial');
    fireEvent.click(screen.getByRole('button', { name: 'Siguiente' }));
    expect(screen.getByText('Historial pagina 2')).toBeVisible();
    clickTab('Turno'); clickTab('Historial');
    expect(screen.getByText('Historial pagina 2')).toBeVisible();
  });

  it('mounts only one history section across the opening, blocked and active Caja views', () => {
    const view = renderCajaPage();
    clickTab('Historial');
    expect(screen.getAllByRole('region', { name: 'Historial de cortes' })).toHaveLength(1);

    fx.hook = makeState({ estadoCaja: 'needs_opening', cajaActual: null });
    view.rerender(<MemoryRouter><CajaPage /></MemoryRouter>);
    expect(screen.getAllByRole('region', { name: 'Historial de cortes' })).toHaveLength(1);

    fx.hook = makeState({ estadoCaja: 'financial_blocked', cajaActual: null });
    view.rerender(<MemoryRouter><CajaPage /></MemoryRouter>);
    expect(screen.getAllByRole('region', { name: 'Historial de cortes' })).toHaveLength(1);
  });

  it('loads Staff audit only after explicit opening and never on tab churn', async () => {
    fx.business = true; fx.hook = makeState({ isCloudCash: true, actorKey: 'admin:one' });
    renderCajaPage(); clickTab('Negocio');
    const summary = screen.getByText(/Auditor/);
    expect(fx.audit).not.toHaveBeenCalled();
    fireEvent.click(summary);
    await waitFor(() => expect(screen.getByTestId('staff-audit')).toBeInTheDocument());
    expect(fx.audit).toHaveBeenCalledTimes(1);
    fireEvent.click(summary); fireEvent.click(summary);
    clickTab('Turno'); clickTab('Negocio');
    expect(fx.audit).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));
    expect(fx.audit).toHaveBeenCalledTimes(2);
  });

  it('falls back to Turno and unmounts business content on authority loss', async () => {
    fx.business = true; fx.hook = makeState({ isCloudCash: true, actorKey: 'admin:one' });
    const view = renderCajaPage(); clickTab('Negocio');
    expect(await screen.findByTestId('business-summary')).toBeVisible();
    fx.business = false; fx.hook = makeState({ isCloudCash: true, isStaff: true, actorKey: 'staff:two' });
    view.rerender(<MemoryRouter><CajaPage /></MemoryRouter>);
    await waitFor(() => expect(screen.queryByRole('tab', { name: 'Negocio' })).not.toBeInTheDocument());
    expect(screen.getByRole('tab', { name: 'Turno' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('business-summary')).not.toBeInTheDocument();
    expect(screen.queryByTestId('staff-audit')).not.toBeInTheDocument();
  });

  it('removes administrative audit from the closed navigation after an actor change', async () => {
    fx.hook = makeState({
      estadoCaja: 'needs_opening', cajaActual: null, isCloudCash: true,
      isCloudCashReadOnly: true, actorKey: 'admin:one'
    });
    const view = renderCajaPage();
    clickTab('Auditoría');
    await waitFor(() => expect(screen.getByTestId('staff-audit')).toBeVisible());

    fx.hook = makeState({
      estadoCaja: 'needs_opening', cajaActual: null, isCloudCash: true,
      isCloudCashReadOnly: true, isStaff: true, actorKey: 'staff:two'
    });
    view.rerender(<MemoryRouter><CajaPage /></MemoryRouter>);

    await waitFor(() => expect(screen.queryByRole('tab', { name: 'Auditoría' })).not.toBeInTheDocument());
    expect(screen.queryByRole('tab', { name: 'Negocio' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('staff-audit')).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Turno' })).toHaveAttribute('aria-selected', 'true');
  });

  it('enforces mutual exclusion, preserves each primary action, and keeps read-only actions disabled', async () => {
    renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Entrada' }));
    fireEvent.click(screen.getByRole('button', { name: 'Salida' }));
    fireEvent.click(screen.getByRole('button', { name: 'Ajuste de caja' }));
    expect(screen.getByRole('dialog', { name: 'Corte de caja del propietario' })).toBeVisible();
    expect(fx.modals.slice(1).every((modal) => modal.open.mock.calls.length === 0)).toBe(true);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar corte' }));
    expect(screen.queryByRole('dialog', { name: 'Corte de caja del propietario' })).not.toBeInTheDocument();

    const individualActions = [
      { button: 'Entrada', dialog: 'Registrar entrada', close: 'Cerrar entrada', modalIndex: 1 },
      { button: 'Salida', dialog: 'Registrar salida', close: 'Cerrar salida', modalIndex: 2 },
      { button: 'Ajuste de caja', dialog: 'Ajuste de caja', close: 'Cerrar ajuste', modalIndex: 3 }
    ];
    for (const action of individualActions) {
      fireEvent.click(screen.getByRole('button', { name: action.button }));
      expect(await screen.findByRole('dialog', { name: action.dialog })).toBeVisible();
      expect(fx.modals[action.modalIndex].open).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('button', { name: action.close }));
      expect(screen.queryByRole('dialog', { name: action.dialog })).not.toBeInTheDocument();
    }

    fireEvent.keyDown(window, { key: 'E', ctrlKey: true, shiftKey: true });
    expect(await screen.findByRole('dialog', { name: 'Registrar entrada' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar entrada' }));
    expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'S', ctrlKey: true, shiftKey: true });
    expect(await screen.findByRole('dialog', { name: 'Registrar salida' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar salida' }));
    expect(screen.queryByRole('dialog', { name: 'Registrar salida' })).not.toBeInTheDocument();

    cleanup(); fx.hook = makeState({ isCloudCash: true, isCloudCashReadOnly: true, actorKey: 'admin:ro' });
    renderCajaPage();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent('Los movimientos, la apertura y el cierre están bloqueados');
    expect(screen.getByRole('button', { name: 'Corte de caja' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Entrada' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Salida' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Ajuste de caja' })).toBeDisabled();
  });

  it('labels the age notice as a review and routes it to the existing close confirmation', () => {
    fx.cashAge = {
      level: 'important',
      label: 'Abierta hace 2 días',
      durationLabel: 'Abierta hace 2 días',
      message: 'Turno abierto desde hace más de 24 horas',
      detail: 'Este recordatorio se debe al tiempo que lleva abierto el turno. Por sí solo no indica un descuadre. Revisa tu corte cuando corresponda.'
    };
    fx.hook = makeState({ isCloudCash: false, cajaActual: {
      id: 'cash-aged', actor_key: 'local:default', fecha_apertura: '2026-08-01T10:00:00.000Z', monto_inicial: '100'
    } });
    renderCajaPage();

    expect(screen.getByText(/Por sí solo no indica un descuadre/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Revisar corte' }));
    expect(screen.getByRole('dialog', { name: 'Corte de caja del propietario' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Abrir arqueo' })).not.toBeInTheDocument();
  });

  it('shows a user-friendly connection warning and forces a verification retry', () => {
    fx.hook = makeState({
      isCloudCash: true,
      isCloudCashReadOnly: true,
      networkUnavailable: true,
      stateKnown: false
    });
    renderCajaPage();

    expect(screen.getByText('No se puede verificar Caja')).toBeVisible();
    expect(screen.getByText(/Caja permanece en modo de solo consulta/i)).toBeVisible();
    expect(screen.queryByText(/Supabase/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar verificación' }));
    expect(fx.retry).toHaveBeenCalledTimes(1);
  });

  it('does not label a network outage as an invalid financial station', () => {
    fx.hook = makeState({
      isCloudCash: true,
      isCloudCashReadOnly: true,
      networkUnavailable: true,
      stateKnown: false,
      estadoCaja: 'financial_blocked',
      cajaActual: null
    });
    renderCajaPage();

    expect(screen.getByText('No se puede verificar Caja')).toBeVisible();
    expect(screen.getByText(/Caja permanece en modo de solo consulta/i)).toBeVisible();
    expect(screen.queryByText(/Supabase/i)).not.toBeInTheDocument();
    expect(screen.queryByText('No se puede verificar la estación financiera.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reintentar verificación' })).toBeEnabled();
  });
});
