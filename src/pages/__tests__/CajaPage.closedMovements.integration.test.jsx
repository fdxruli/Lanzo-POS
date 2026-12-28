// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fx = vi.hoisted(() => ({
  hook: null,
  runtime: {
    generation: 1,
    status: 'granted',
    sessionId: 'session-admin-a',
    actorType: 'admin',
    actorKey: 'admin:a',
    tenant: { opaqueId: 'business-a', databaseName: 'business_a', generation: 1 }
  },
  runtimeListeners: new Set(),
  readCashHistory: vi.fn(),
  readClosedMovements: vi.fn()
}));

vi.mock('../../hooks/useCaja', () => ({ useCaja: () => fx.hook }));
vi.mock('../../services/auth/actorRuntimeController', () => ({
  ACTOR_RUNTIME_STATUS: { LOCKED: 'locked', AUTHENTICATING: 'authenticating', HANDOFF_CHECK: 'handoff_check', GRANTED: 'granted' },
  actorRuntimeController: {
    subscribe: (listener) => {
      fx.runtimeListeners.add(listener);
      return () => fx.runtimeListeners.delete(listener);
    },
    getState: () => fx.runtime,
    capture: () => ({ ...fx.runtime, tenant: { ...fx.runtime.tenant }, assertCurrent: vi.fn() })
  }
}));
vi.mock('../../hooks/useModal', async () => {
  const React = await import('react');
  return {
    useModal: () => {
      const [isOpen, setIsOpen] = React.useState(false);
      return { isOpen, open: () => setIsOpen(true), close: () => setIsOpen(false) };
    }
  };
});
vi.mock('../../hooks/useRecentActivity', () => ({ useRecentActivity: () => ({ lastActivity: null, isActive: true }) }));
vi.mock('../../store/useAppStore', () => ({
  useAppStore: (selector) => selector({
    isBackupLoading: false,
    companyProfile: { name: 'Negocio de prueba', timezone: 'America/Mexico_City' },
    setBackupLoading: vi.fn(),
    isDriveConnected: false,
    markDriveNeedsReauth: vi.fn()
  })
}));
vi.mock('../../services/utils', () => ({ showConfirmModal: vi.fn(), showMessageModal: vi.fn() }));
vi.mock('../../services/dataTransfer', () => ({
  downloadBackupSmart: vi.fn(), BACKUP_ABORT_REASON: 'aborted', BACKUP_WARNING_BLOB_PERF: 'blob',
  BACKUP_WARNING_PARTIAL_COVERAGE: 'partial'
}));
vi.mock('../../services/backup/backupManager', () => ({ backupManager: { backup: vi.fn() } }));
vi.mock('../../services/auth/useSettingsAccess', () => ({ useSettingsAccess: () => ({ canAccessSection: () => false }) }));
vi.mock('../../services/googleDriveService', () => ({ uploadBackup: vi.fn() }));
vi.mock('../../services/Logger', () => ({ default: { error: vi.fn(), warn: vi.fn(), log: vi.fn() } }));
vi.mock('../../services/cash/businessCashSummary', () => ({
  canShowBusinessCashSummary: () => false,
  getCashSessionAge: () => ({ level: 'normal', label: 'Abierta hace 1 h' }),
  getCashSessionStationLabel: (session) => session?.station_name || 'Estación principal',
  isOpenBusinessCashSession: () => false
}));
vi.mock('../../services/cash/cashSessionAgeAttention', () => ({
  getCashSessionAttentionDomId: (id) => `cash-session-attention-${id}`,
  getCashSessionAttentionTargetId: (session) => session?.id || null,
  getNextCashSessionAgeTransitionAt: () => null
}));
vi.mock('../../services/cash/cashDeviceLabel', () => ({ buildLegacyCashAdoptionConfirmation: () => '' }));
vi.mock('../../pwa/adminUpdateSafety', async () => {
  const actual = await vi.importActual('../../pwa/adminUpdateSafety');
  return { ...actual, registerAdminUpdateBlocker: vi.fn() };
});
vi.mock('../../hooks/useBotScreenContext', () => ({ usePublishBotScreen: vi.fn() }));
vi.mock('../../components/common/AuditModal', () => ({ default: () => null }));
vi.mock('../../components/caja/modals', () => ({
  EditInitialModal: () => null,
  CashAdjustmentModal: () => null,
  CashEntryModal: () => null,
  CashExitModal: () => null,
  ResumenEstadisticoModal: () => null
}));
vi.mock('../../components/caja/sections', async () => {
  const { default: CajaMovementsList } = await vi.importActual('../../components/caja/sections/CajaMovementsList.jsx');
  const { default: CajaHistoryList } = await vi.importActual('../../components/caja/sections/CajaHistoryList.jsx');
  return {
    CajaMovementsList,
    CajaHistoryList,
    CajaStatusCard: () => null,
    CajaActionsCard: () => null,
    CajaStaffAuditPanel: () => null,
    CajaBusinessCashSummary: () => null,
    CajaAdminCashAuditModal: () => null,
    CajaPostDowngradeReconciliationPanel: () => null,
    CajaOpeningPanel: () => null,
    CajaLegacyCashTransition: () => null,
    FinancialDiagnosticsPanel: () => null,
    CajaSectionTabs: ({ sections, activeSection, onChange }) => (
      <nav aria-label="Secciones de Caja">
        {sections.map((section) => (
          <button key={section.id} type="button" role="tab" aria-selected={activeSection === section.id} onClick={() => onChange(section.id)}>
            {section.label}
          </button>
        ))}
      </nav>
    )
  };
});

import CajaPage from '../CajaPage';

const session = (id, closedAt, responsible) => ({
  id,
  status: 'closed',
  fecha_apertura: '2026-12-20T10:00:00.000Z',
  fecha_cierre: closedAt,
  actor_key: fx.hook.cashActor.actorKey,
  cash_station_id: fx.hook.aperturaPendiente?.cashStationId || 'station-a',
  responsable_apertura: responsible,
  station_name: 'Estación principal'
});

const makeState = (overrides = {}) => {
  const actorKey = overrides.actorKey || 'admin:a';
  return {
    cajaActual: { id: 'cash-open-a', actor_key: actorKey, estado: 'abierta', monto_inicial: '100' },
    historialCajas: [],
    movimientosCaja: [],
    isLoading: false,
    estadoCaja: 'open',
    aperturaPendiente: { cashStationId: 'station-a', localStationKey: 'local:station-a' },
    error: null,
    totalesTurno: { ventasContado: '0', abonosFiado: '0' },
    isCloudCash: false,
    isCloudCashReadOnly: false,
    networkUnavailable: false,
    stateKnown: true,
    financialCode: null,
    isRetrying: false,
    cashActor: { actorKey, isStaff: false, responsibleName: 'Administradora' },
    cashHistoryPreferenceScope: 'business-a|admin:a',
    adminCashSessions: [],
    legacyAdminCashSessions: [],
    legacyCashAdoptionRecoveries: [],
    readCashHistory: fx.readCashHistory,
    readClosedMovements: fx.readClosedMovements,
    listCashSessionsForAudit: vi.fn(),
    getCashSessionDetailForAudit: vi.fn(),
    cerrarCajaAdministrativamente: vi.fn(),
    adoptarCajaLegacy: vi.fn(),
    abrirCaja: vi.fn(),
    ajustarMontoInicial: vi.fn(),
    realizarAuditoriaYCerrar: vi.fn(),
    registrarMovimiento: vi.fn(),
    calcularTotalTeorico: vi.fn().mockResolvedValue('100'),
    registrarAjusteCaja: vi.fn(),
    sincronizarEstadoCaja: vi.fn(),
    reintentarVerificacion: vi.fn(),
    obtenerResumenEstadistico: vi.fn(),
    descargarReporteCaja: vi.fn(),
    verificarExcesoLiquidez: vi.fn().mockResolvedValue(false),
    CAJA_CONFIG: { MAX_CASH_THRESHOLD: 50000 },
    ...overrides
  };
};

const renderPage = () => render(<MemoryRouter initialEntries={['/caja']}><CajaPage /></MemoryRouter>);
const openMovements = () => fireEvent.click(screen.getByRole('tab', { name: 'Movimientos' }));

beforeEach(() => {
  cleanup();
  sessionStorage.clear();
  fx.runtime = {
    generation: 1, status: 'granted', sessionId: 'session-admin-a', actorType: 'admin', actorKey: 'admin:a',
    tenant: { opaqueId: 'business-a', databaseName: 'business_a', generation: 1 }
  };
  fx.readCashHistory.mockReset();
  fx.readClosedMovements.mockReset();
  fx.hook = makeState();
});

afterEach(cleanup);

describe('CajaPage closed movement integration', () => {
  it('keeps the current turn as default and mounts historical reads only after selecting closed turns', async () => {
    const closedTurn = session('closed-a', '2026-12-20T11:00:00.000Z', 'Administradora');
    fx.readClosedMovements.mockImplementation((id) => id
      ? { movements: [], historyCoverage: { complete: true, omittedCount: 0 } }
      : { sessions: [closedTurn], historyCoverage: { complete: true, omittedCount: 0 } });
    fx.readCashHistory.mockResolvedValue({
      success: true,
      cashSessions: [{ ...closedTurn, historyMovements: [], historyMovementCount: 3, historyCoverage: { complete: false, truncated: true, omittedCount: 3 } }],
      historyCoverage: { complete: false, truncated: true, syncDeferred: false, omittedCount: 3 }
    });
    fx.hook = makeState({ isCloudCash: true, cashHistoryPreferenceScope: 'business-a|admin:a' });

    renderPage();
    openMovements();

    expect(screen.getByRole('heading', { name: 'Movimientos del turno' })).toBeVisible();
    expect(screen.getByText('No hay movimientos registrados.')).toBeVisible();
    expect(fx.readClosedMovements).not.toHaveBeenCalled();
    expect(fx.readCashHistory).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    expect(await screen.findByRole('combobox', { name: 'Turno cerrado' })).toBeVisible();
    await waitFor(() => expect(fx.readClosedMovements).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('heading', { name: 'Movimientos del turno cerrado' })).toBeVisible();
    expect(fx.readCashHistory).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Consultar historial Cloud' }));
    expect(await screen.findByText('No se pudo confirmar si este turno tiene movimientos. La consulta es parcial.')).toBeVisible();
    expect(fx.readCashHistory).toHaveBeenCalledTimes(1);
    expect(fx.readCashHistory).toHaveBeenCalledWith({ includeMovements: true });
    expect(screen.getByText('No hay movimientos registrados.')).not.toBeVisible();
  });

  it('preserves active-turn filters and uses the closed-turn selector and filters without mixing rows', async () => {
    const closedNewest = session('closed-newest', '2026-12-21T11:00:00.000Z', 'Ana');
    const closedOlder = session('closed-older', '2026-12-20T11:00:00.000Z', 'Beto');
    fx.readClosedMovements.mockImplementation((id) => id
      ? {
        movements: [{ id: `movement-${id}`, tipo: 'entrada', monto: '25', concepto: id === 'closed-newest' ? 'Abono de turno nuevo' : 'Entrada histórica de Beto' }],
        historyCoverage: { complete: true, omittedCount: 0 }
      }
      : { sessions: [closedOlder, closedNewest], historyCoverage: { complete: true, omittedCount: 0 } });
    fx.hook = makeState({ movimientosCaja: [
      { id: 'current-match', tipo: 'entrada', monto: '12', concepto: 'Entrada para conservar filtro' },
      { id: 'current-other', tipo: 'salida', monto: '4', concepto: 'Otro movimiento actual' }
    ] });

    renderPage();
    openMovements();
    fireEvent.change(screen.getByRole('textbox', { name: 'Buscar movimientos por concepto' }), {
      target: { value: 'conservar filtro' }
    });
    expect(screen.getByText('Entrada para conservar filtro')).toBeVisible();
    expect(screen.queryByText('Otro movimiento actual')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    expect(await screen.findByText('Abono de turno nuevo')).toBeVisible();
    const selector = screen.getByRole('combobox', { name: 'Turno cerrado' });
    fireEvent.change(selector, { target: { value: 'closed-older' } });
    expect(await screen.findByText('Entrada histórica de Beto')).toBeVisible();
    fireEvent.change(screen.getByRole('textbox', { name: 'Buscar movimientos por concepto' }), {
      target: { value: 'Beto' }
    });
    expect(screen.getByText('Entrada histórica de Beto')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Turno actual' }));
    expect(screen.getByText('Entrada para conservar filtro')).toBeVisible();
    expect(screen.queryByText('Otro movimiento actual')).not.toBeInTheDocument();
    expect(screen.getByText('Entrada histórica de Beto')).not.toBeVisible();
  });

  it('resets the historical pane when the actor, business, station or authority context changes', async () => {
    const adminTurn = session('admin-turn', '2026-12-20T11:00:00.000Z', 'Administradora');
    fx.readClosedMovements.mockImplementation((id) => id
      ? { movements: [{ id: `movement-${id}`, tipo: 'entrada', monto: '20', concepto: `Histórico ${id}` }], historyCoverage: { complete: true, omittedCount: 0 } }
      : { sessions: [adminTurn], historyCoverage: { complete: true, omittedCount: 0 } });

    const view = renderPage();
    openMovements();
    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    expect(await screen.findByText('Histórico admin-turn')).toBeVisible();

    const staffTurn = {
      ...session('staff-turn', '2026-12-22T11:00:00.000Z', 'Personal'),
      actor_key: 'staff:b',
      cash_station_id: 'station-b'
    };
    fx.runtime = {
      generation: 2, status: 'granted', sessionId: 'session-staff-b', actorType: 'staff', actorKey: 'staff:b',
      tenant: { opaqueId: 'business-b', databaseName: 'business_b', generation: 2 }
    };
    fx.readClosedMovements.mockImplementation((id) => id
      ? { movements: [{ id: `movement-${id}`, tipo: 'entrada', monto: '20', concepto: `Histórico ${id}` }], historyCoverage: { complete: true, omittedCount: 0 } }
      : { sessions: [staffTurn], historyCoverage: { complete: true, omittedCount: 0 } });
    fx.hook = makeState({
      actorKey: 'staff:b',
      cashActor: { actorKey: 'staff:b', isStaff: true, responsibleName: 'Personal' },
      cashHistoryPreferenceScope: 'business-b|staff:b',
      aperturaPendiente: { cashStationId: 'station-b', localStationKey: 'local:station-b' },
      isCloudCash: true
    });
    await act(async () => {
      view.rerender(<MemoryRouter initialEntries={['/caja']}><CajaPage /></MemoryRouter>);
      fx.runtimeListeners.forEach((listener) => listener(fx.runtime));
    });

    expect(screen.queryByText('Histórico admin-turn')).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Turno' })).toHaveAttribute('aria-selected', 'true');
    openMovements();
    expect(screen.getByRole('button', { name: 'Turno actual' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('Histórico staff-turn')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    expect(await screen.findByText('Histórico staff-turn')).toBeVisible();
    expect(screen.queryByText('Histórico admin-turn')).not.toBeInTheDocument();
  });

  it('keeps the no-open-turn movement history behavior unchanged', async () => {
    const closedTurn = session('closed-before-opening', '2026-12-20T11:00:00.000Z', 'Administradora');
    fx.readClosedMovements.mockImplementation((id) => id
      ? { movements: [{ id: 'closed-movement', tipo: 'entrada', monto: '15', concepto: 'Movimiento antes de abrir' }], historyCoverage: { complete: true, omittedCount: 0 } }
      : { sessions: [closedTurn], historyCoverage: { complete: true, omittedCount: 0 } });
    fx.hook = makeState({ estadoCaja: 'needs_opening', cajaActual: null });

    renderPage();
    openMovements();

    expect(await screen.findByText('Movimiento antes de abrir')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Turno actual' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Turnos cerrados' })).not.toBeInTheDocument();
  });
});
