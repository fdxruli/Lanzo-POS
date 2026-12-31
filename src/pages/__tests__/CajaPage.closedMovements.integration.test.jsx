// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  readClosedMovements: vi.fn(),
  useRealCaja: false,
  cashMode: null,
  getCurrentCashSession: vi.fn(),
  showOpeningAction: false,
  openResult: undefined,
  openActionPromise: null,
  showLegacyAction: false,
  adoptionActionPromise: null,
  showConfirmModal: vi.fn(),
  showMessageModal: vi.fn()
}));

vi.mock('../../hooks/useCaja', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, useCaja: (...args) => fx.useRealCaja ? actual.useCaja(...args) : fx.hook };
});
vi.mock('../../services/cash/cashRepository', () => ({
  cashRepository: {
    getMode: () => fx.cashMode,
    getCurrentCashSession: (...args) => fx.getCurrentCashSession(...args),
    invalidateCashReadGenerations: vi.fn(),
    listCashSessionsForAudit: vi.fn(),
    getCashSessionDetailForAudit: vi.fn(),
    readCashHistory: (...args) => fx.readCashHistory(...args),
    closeCashSession: vi.fn(),
    adminCloseCashSession: vi.fn(),
    openCashSession: vi.fn(),
    registerMovement: vi.fn(),
    adjustInitialFund: vi.fn(),
    adoptLegacyCashSession: vi.fn()
  }
}));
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
vi.mock('../../services/utils', () => ({
  showConfirmModal: (...args) => fx.showConfirmModal(...args),
  showMessageModal: (...args) => fx.showMessageModal(...args)
}));
vi.mock('../../services/dataTransfer', () => ({
  downloadBackupSmart: vi.fn(), BACKUP_ABORT_REASON: 'aborted', BACKUP_WARNING_BLOB_PERF: 'blob',
  BACKUP_WARNING_PARTIAL_COVERAGE: 'partial'
}));
vi.mock('../../services/backup/backupManager', () => ({ backupManager: { backup: vi.fn() } }));
vi.mock('../../services/auth/useSettingsAccess', () => ({ useSettingsAccess: () => ({ canAccessSection: () => false }) }));
vi.mock('../../services/googleDriveService', () => ({ uploadBackup: vi.fn() }));
vi.mock('../../services/Logger', () => ({ default: { error: vi.fn(), warn: vi.fn(), log: vi.fn() } }));
vi.mock('../../services/auth/useActorRuntimeSnapshot', () => ({ useActorRuntimeSnapshot: () => fx.runtime }));
vi.mock('../../services/cash/cashActor', async (load) => ({
  ...await load(),
  getCashMode: () => fx.useRealCaja
    ? fx.cashMode
    : ({ cloudEnabled: fx.hook.isCloudCash, actor: fx.hook.cashActor })
}));
vi.mock('../../services/financial/financialIntentObservability', () => ({
  getFinancialDiagnosticSnapshot: async () => ({
    diagnostics: [], summary: { requiringAttention: 0, coverage: { complete: true } }
  }),
  scanCashMovementPreflight: async () => ({ complete: true, ambiguous: false, blocking: [] })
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
  const { default: CajaBusinessCashSummary } = await vi.importActual('../../components/caja/sections/CajaBusinessCashSummary.jsx');
  const { default: FinancialDiagnosticsPanel } = await vi.importActual('../../components/caja/sections/FinancialDiagnosticsPanel.jsx');
  const { default: CajaSectionTabs } = await vi.importActual('../../components/caja/sections/CajaSectionTabs.jsx');
  return {
    CajaMovementsList,
    CajaHistoryList,
    CajaStatusCard: () => null,
    CajaActionsCard: () => null,
    CajaStaffAuditPanel: () => null,
    CajaBusinessCashSummary,
    CajaAdminCashAuditModal: () => null,
    CajaPostDowngradeReconciliationPanel: () => null,
    CajaOpeningPanel: ({ onOpen }) => fx.showOpeningAction ? (
      <button type="button" onClick={() => {
        fx.openActionPromise = (async () => { fx.openResult = await onOpen({ montoInicial: '0' }); })();
      }}>Start Caja opening</button>
    ) : null,
    CajaLegacyCashTransition: ({ sessions = [], onAdopt, isAdopting }) => (
      fx.showLegacyAction && sessions.length ? (
        <button type="button" disabled={isAdopting} onClick={() => {
          fx.adoptionActionPromise = onAdopt(sessions[0]);
        }}>Adopt legacy Caja</button>
      ) : null
    ),
    FinancialDiagnosticsPanel,
    CajaSectionTabs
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
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};
const cloudSession = (id, closedAt, responsible, movements = [], historyCoverage = { complete: true, omittedCount: 0 }) => ({
  ...session(id, closedAt, responsible),
  historyMovements: movements,
  historyCoverage
});
const cloudResponse = (cashSessions, historyCoverage = { complete: true, omittedCount: 0 }) => ({
  success: true,
  cashSessions,
  historyCoverage
});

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
  fx.useRealCaja = false;
  fx.cashMode = null;
  fx.getCurrentCashSession.mockReset();
  fx.showOpeningAction = false;
  fx.openResult = undefined;
  fx.openActionPromise = null;
  fx.showLegacyAction = false;
  fx.adoptionActionPromise = null;
  fx.showConfirmModal.mockReset();
  fx.showMessageModal.mockReset();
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

  it('keeps movement ids unique across current and historical instances', async () => {
    const closedTurn = session('closed-for-ids', '2026-12-21T11:00:00.000Z', 'Ana');
    fx.readClosedMovements.mockImplementation((id) => id
      ? { movements: [{ id: 'closed-id-row', tipo: 'entrada', monto: '10', concepto: 'Movimiento cerrado' }], historyCoverage: { complete: true } }
      : { sessions: [closedTurn], historyCoverage: { complete: true } });
    const view = renderPage();
    openMovements();

    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    expect(await screen.findByText('Movimiento cerrado')).toBeVisible();

    const sections = [...view.container.querySelectorAll('section[aria-labelledby]')]
      .filter((section) => /Movimientos del turno/.test(section.querySelector('h3.section-title')?.textContent || ''));
    expect(sections).toHaveLength(2);
    const ids = [...view.container.querySelectorAll('[id]')].map((element) => element.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('labels each mounted movement region with its own heading', async () => {
    const closedTurn = session('closed-for-labels', '2026-12-21T11:00:00.000Z', 'Ana');
    fx.readClosedMovements.mockImplementation((id) => id
      ? { movements: [{ id: 'closed-label-row', tipo: 'entrada', monto: '10', concepto: 'Movimiento cerrado para etiquetas' }], historyCoverage: { complete: true } }
      : { sessions: [closedTurn], historyCoverage: { complete: true } });
    const view = renderPage();
    openMovements();

    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    expect(await screen.findByText('Movimiento cerrado para etiquetas')).toBeVisible();

    const sections = [...view.container.querySelectorAll('section[aria-labelledby]')]
      .filter((section) => /Movimientos del turno/.test(section.querySelector('h3.section-title')?.textContent || ''));
    expect(sections).toHaveLength(2);
    for (const section of sections) {
      const labelId = section.getAttribute('aria-labelledby');
      const label = section.querySelector('h3.section-title');
      expect(labelId).toBeTruthy();
      expect(label?.id).toBe(labelId);
      expect(section.contains(document.getElementById(labelId))).toBe(true);
      expect(section.querySelector('.movements-list')?.id).toBeTruthy();
    }
    expect(sections.map((section) => section.querySelector('h3')?.textContent)).toEqual([
      'Movimientos del turno',
      'Movimientos del turno cerrado'
    ]);
  });

  it('revalidates local turns and selected movements on return while preserving selection and filters', async () => {
    const closedNewest = session('closed-newest', '2026-12-22T11:00:00.000Z', 'Ana');
    const closedOlder = session('closed-older', '2026-12-21T11:00:00.000Z', 'Beto');
    let projectionVersion = 1;
    const readIds = [];
    fx.readClosedMovements.mockImplementation((id) => {
      readIds.push(id || null);
      if (id) {
        const concept = id === 'closed-older'
          ? projectionVersion === 1 ? 'Beto histórico anterior' : 'Beto histórico actualizado'
          : 'Ana histórico';
        return { movements: [
          { id: `cash-${id}`, tipo: 'salida', monto: '25', concepto: concept },
          { id: `other-${id}`, tipo: 'entrada', monto: '8', concepto: 'Entrada fuera del filtro' }
        ], historyCoverage: { complete: true, omittedCount: 0 } };
      }
      return { sessions: [closedNewest, closedOlder], historyCoverage: { complete: true, omittedCount: 0 } };
    });

    renderPage();
    openMovements();
    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    expect(await screen.findByText('Ana histórico')).toBeVisible();

    const selector = screen.getByRole('combobox', { name: 'Turno cerrado' });
    fireEvent.change(selector, { target: { value: 'closed-older' } });
    expect(await screen.findByText('Beto histórico anterior')).toBeVisible();
    const typeFilter = screen.getByRole('combobox', { name: 'Filtrar por tipo de movimiento' });
    fireEvent.change(typeFilter, { target: { value: 'salida' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Buscar movimientos por concepto' }), {
      target: { value: 'Beto' }
    });
    expect(screen.getByText('Beto histórico anterior')).toBeVisible();
    expect(screen.queryByText('Entrada fuera del filtro')).not.toBeInTheDocument();

    projectionVersion = 2;
    fireEvent.click(screen.getByRole('button', { name: 'Turno actual' }));
    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    expect(await screen.findByText('Beto histórico actualizado')).toBeVisible();
    expect(screen.getByRole('combobox', { name: 'Turno cerrado' })).toHaveValue('closed-older');
    expect(screen.getByRole('combobox', { name: 'Filtrar por tipo de movimiento' })).toHaveValue('salida');
    expect(screen.getByRole('textbox', { name: 'Buscar movimientos por concepto' })).toHaveValue('Beto');
    expect(screen.queryByText('Beto histórico anterior')).not.toBeInTheDocument();
    expect(screen.queryByText('Entrada fuera del filtro')).not.toBeInTheDocument();
    expect(readIds.filter((id) => id === null)).toHaveLength(2);
    expect(readIds.filter((id) => id === 'closed-older')).toHaveLength(2);
  });

  it('revalidates a selected Cloud snapshot once and hides the old snapshot while refreshing', async () => {
    const closedTurn = session('cloud-turn', '2026-12-22T11:00:00.000Z', 'Ana');
    let resolveRefresh;
    const cloudMovements = fx.readCashHistory
      .mockResolvedValueOnce({ success: true, cashSessions: [{
        ...closedTurn,
        historyMovements: [{ id: 'cloud-v1', tipo: 'entrada', monto: '20', concepto: 'Cloud verificado anterior' }],
        historyCoverage: { complete: true, omittedCount: 0 }
      }], historyCoverage: { complete: true, omittedCount: 0 } })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }));
    fx.readClosedMovements.mockReturnValue({ sessions: [closedTurn], historyCoverage: { complete: true, omittedCount: 0 } });
    fx.hook = makeState({ isCloudCash: true });

    renderPage();
    openMovements();
    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Consultar historial Cloud' })).toBeVisible(), { timeout: 1000 });
    fireEvent.click(screen.getByRole('button', { name: 'Consultar historial Cloud' }));
    await waitFor(() => expect(screen.getByText('Cloud verificado anterior')).toBeVisible(), { timeout: 1000 });
    expect(cloudMovements).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Turno actual' }));
    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    await waitFor(() => expect(cloudMovements).toHaveBeenCalledTimes(2), { timeout: 1000 });
    expect(screen.getByText('Consultando movimientos Cloud…')).toBeVisible();
    expect(screen.queryByText('Cloud verificado anterior')).not.toBeVisible();

    resolveRefresh({ success: true, cashSessions: [{
      ...closedTurn,
      historyMovements: [{ id: 'cloud-v2', tipo: 'entrada', monto: '22', concepto: 'Cloud verificado actualizado' }],
      historyCoverage: { complete: true, omittedCount: 0 }
    }], historyCoverage: { complete: true, omittedCount: 0 } });
    expect(await screen.findByText('Cloud verificado actualizado')).toBeVisible();
    expect(screen.queryByText('Cloud verificado anterior')).not.toBeInTheDocument();
    expect(screen.getByText('Consulta Cloud completa y vigente al momento de la lectura.')).toBeVisible();
    expect(cloudMovements).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['A se resuelve antes que B', 'a-first'],
    ['B se resuelve antes que A', 'b-first']
  ])('invalida la consulta Cloud anterior y protege la lectura actual cuando %s', async (_label, order) => {
    const requestA = deferred();
    const requestB = deferred();
    const staleTurn = cloudSession('stale-cloud-turn', '2026-12-23T11:00:00.000Z', 'Ana', [
      { id: 'stale-cloud-row', tipo: 'entrada', monto: '20', concepto: 'Respuesta Cloud obsoleta A' }
    ]);
    const currentTurn = cloudSession('current-cloud-turn', '2026-12-24T11:00:00.000Z', 'Beto', [
      { id: 'current-cloud-row', tipo: 'entrada', monto: '22', concepto: 'Respuesta Cloud vigente B' }
    ]);
    fx.readCashHistory
      .mockImplementationOnce(() => requestA.promise)
      .mockImplementationOnce(() => requestB.promise);
    fx.readClosedMovements.mockReturnValue({ sessions: [session('local-turn', '2026-12-22T11:00:00.000Z', 'Local')], historyCoverage: { complete: true, omittedCount: 0 } });
    fx.hook = makeState({ isCloudCash: true });

    renderPage();
    openMovements();
    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Consultar historial Cloud' }));
    await waitFor(() => expect(fx.readCashHistory).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'Turno actual' }));
    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    await act(async () => { await Promise.resolve(); });
    expect(fx.readCashHistory).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Consultando movimientos Cloud…')).toBeVisible();

    if (order === 'a-first') {
      await act(async () => {
        requestA.resolve(cloudResponse([staleTurn]));
        await requestA.promise;
      });
      expect(screen.getByText('Consultando movimientos Cloud…')).toBeVisible();
      expect(screen.queryByText('Respuesta Cloud obsoleta A')).not.toBeInTheDocument();
      await act(async () => {
        requestB.resolve(cloudResponse([currentTurn]));
        await requestB.promise;
      });
    } else {
      await act(async () => {
        requestB.resolve(cloudResponse([currentTurn]));
        await requestB.promise;
      });
      expect(await screen.findByText('Respuesta Cloud vigente B')).toBeVisible();
      await act(async () => {
        requestA.resolve(cloudResponse([staleTurn]));
        await requestA.promise;
      });
    }

    expect(await screen.findByText('Respuesta Cloud vigente B')).toBeVisible();
    expect(screen.queryByText('Respuesta Cloud obsoleta A')).not.toBeInTheDocument();
    expect(screen.getByText('Consulta Cloud completa y vigente al momento de la lectura.')).toBeVisible();
    expect(fx.readCashHistory).toHaveBeenCalledTimes(2);
  });

  it('downgrades an old empty Cloud snapshot to unverified when its revalidation fails', async () => {
    const requestB = deferred();
    const emptyTurn = cloudSession('empty-cloud-turn', '2026-12-24T11:00:00.000Z', 'Ana');
    fx.readCashHistory
      .mockResolvedValueOnce(cloudResponse([emptyTurn]))
      .mockImplementationOnce(() => requestB.promise);
    fx.readClosedMovements.mockReturnValue({ sessions: [emptyTurn], historyCoverage: { complete: true, omittedCount: 0 } });
    fx.hook = makeState({ isCloudCash: true });

    renderPage();
    openMovements();
    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Consultar historial Cloud' }));
    expect(await screen.findByText('Consulta Cloud completa y vigente al momento de la lectura.')).toBeVisible();
    const historyRegion = screen.getByRole('region', { name: 'Movimientos del turno cerrado' });
    expect(within(historyRegion).getByText('No hay movimientos registrados.')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Turno actual' }));
    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    await act(async () => { await Promise.resolve(); });
    expect(fx.readCashHistory).toHaveBeenCalledTimes(2);
    await act(async () => {
      requestB.reject(new Error('Cloud indisponible para la actualización'));
      await requestB.promise.catch(() => {});
    });

    expect(within(historyRegion).getByText('No se pudo confirmar si este turno tiene movimientos. La consulta es parcial.')).toBeVisible();
    expect(screen.getByText(/La lectura Cloud anterior quedó sin revalidar/)).toBeVisible();
    expect(within(historyRegion).queryByText('No hay movimientos registrados.')).not.toBeInTheDocument();
  });

  it('ignores a stale Cloud error and completion without clearing the newer request lock', async () => {
    const requestA = deferred();
    const requestB = deferred();
    const currentTurn = cloudSession('cloud-after-stale-error', '2026-12-25T11:00:00.000Z', 'Beto', [
      { id: 'after-error-row', tipo: 'entrada', monto: '22', concepto: 'Cloud vigente después del error' }
    ]);
    fx.readCashHistory
      .mockImplementationOnce(() => requestA.promise)
      .mockImplementationOnce(() => requestB.promise);
    fx.readClosedMovements.mockReturnValue({ sessions: [session('local-error-turn', '2026-12-22T11:00:00.000Z', 'Local')], historyCoverage: { complete: true, omittedCount: 0 } });
    fx.hook = makeState({ isCloudCash: true });

    renderPage();
    openMovements();
    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Consultar historial Cloud' }));
    await waitFor(() => expect(fx.readCashHistory).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'Turno actual' }));
    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    await act(async () => { await Promise.resolve(); });
    expect(fx.readCashHistory).toHaveBeenCalledTimes(2);

    await act(async () => {
      requestA.reject(new Error('Error perteneciente a la lectura invalidada A'));
      await requestA.promise.catch(() => {});
    });
    expect(screen.getByText('Consultando movimientos Cloud…')).toBeVisible();
    expect(screen.queryByText(/Error perteneciente a la lectura invalidada A/)).not.toBeInTheDocument();
    expect(fx.readCashHistory).toHaveBeenCalledTimes(2);

    await act(async () => {
      requestB.resolve(cloudResponse([currentTurn]));
      await requestB.promise;
    });
    expect(await screen.findByText('Cloud vigente después del error')).toBeVisible();
    expect(fx.readCashHistory).toHaveBeenCalledTimes(2);
  });

  it('deduplicates each Cloud activation and preserves selected turn and filters across repeated refreshes', async () => {
    const newest = cloudSession('cloud-newest', '2026-12-25T11:00:00.000Z', 'Ana', [
      { id: 'newest-row', tipo: 'entrada', monto: '12', concepto: 'Entrada de Ana' }
    ]);
    const older = cloudSession('cloud-older', '2026-12-24T11:00:00.000Z', 'Beto', [
      { id: 'older-out-v1', tipo: 'salida', monto: '25', concepto: 'Beto histórico anterior' },
      { id: 'older-in-v1', tipo: 'entrada', monto: '8', concepto: 'Beto fuera del filtro' }
    ]);
    const olderUpdated = cloudSession('cloud-older', '2026-12-24T11:00:00.000Z', 'Beto', [
      { id: 'older-out-v2', tipo: 'salida', monto: '27', concepto: 'Beto histórico actualizado' },
      { id: 'older-in-v2', tipo: 'entrada', monto: '9', concepto: 'Beto fuera del filtro actualizado' }
    ]);
    const olderUpdatedAgain = cloudSession('cloud-older', '2026-12-24T11:00:00.000Z', 'Beto', [
      { id: 'older-out-v3', tipo: 'salida', monto: '29', concepto: 'Beto histórico del segundo ciclo' }
    ]);
    fx.readCashHistory
      .mockResolvedValueOnce(cloudResponse([newest, older]))
      .mockResolvedValueOnce(cloudResponse([newest, olderUpdated]))
      .mockResolvedValueOnce(cloudResponse([newest, olderUpdatedAgain]));
    fx.readClosedMovements.mockReturnValue({ sessions: [newest, older], historyCoverage: { complete: true, omittedCount: 0 } });
    fx.hook = makeState({ isCloudCash: true });

    renderPage();
    openMovements();
    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Consultar historial Cloud' }));
    expect(await screen.findByText('Entrada de Ana')).toBeVisible();
    fireEvent.change(screen.getByRole('combobox', { name: 'Turno cerrado' }), { target: { value: 'cloud-older' } });
    expect(await screen.findByText('Beto histórico anterior')).toBeVisible();
    fireEvent.change(screen.getByRole('combobox', { name: 'Filtrar por tipo de movimiento' }), { target: { value: 'salida' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Buscar movimientos por concepto' }), { target: { value: 'Beto' } });

    fireEvent.click(screen.getByRole('button', { name: 'Turno actual' }));
    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    expect(await screen.findByText('Beto histórico actualizado')).toBeVisible();
    expect(fx.readCashHistory).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('combobox', { name: 'Turno cerrado' })).toHaveValue('cloud-older');
    expect(screen.getByRole('combobox', { name: 'Filtrar por tipo de movimiento' })).toHaveValue('salida');
    expect(screen.getByRole('textbox', { name: 'Buscar movimientos por concepto' })).toHaveValue('Beto');
    expect(screen.queryByText('Beto fuera del filtro actualizado')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Turno actual' }));
    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    expect(await screen.findByText('Beto histórico del segundo ciclo')).toBeVisible();
    expect(fx.readCashHistory).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('combobox', { name: 'Turno cerrado' })).toHaveValue('cloud-older');
    expect(screen.getByRole('combobox', { name: 'Filtrar por tipo de movimiento' })).toHaveValue('salida');
    expect(screen.getByRole('textbox', { name: 'Buscar movimientos por concepto' })).toHaveValue('Beto');
  });

  it('does not expose a pending Cloud response after actor, business, station and authority change', async () => {
    const requestA = deferred();
    const adminTurn = session('admin-cloud-turn', '2026-12-24T11:00:00.000Z', 'Administradora');
    fx.readCashHistory.mockImplementationOnce(() => requestA.promise);
    fx.readClosedMovements.mockImplementation((id) => id
      ? { movements: [{ id: 'staff-current-row', tipo: 'entrada', monto: '18', concepto: 'Movimiento del nuevo contexto' }], historyCoverage: { complete: true } }
      : { sessions: [adminTurn], historyCoverage: { complete: true } });
    fx.hook = makeState({ isCloudCash: true });

    const view = renderPage();
    openMovements();
    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Consultar historial Cloud' }));
    await waitFor(() => expect(fx.readCashHistory).toHaveBeenCalledTimes(1));

    fx.runtime = {
      generation: 2, status: 'granted', sessionId: 'session-staff-b', actorType: 'staff', actorKey: 'staff:b',
      tenant: { opaqueId: 'business-b', databaseName: 'business_b', generation: 2 }
    };
    fx.hook = makeState({
      actorKey: 'staff:b',
      cashActor: { actorKey: 'staff:b', isStaff: true, responsibleName: 'Personal' },
      cashHistoryPreferenceScope: 'business-b|staff:b',
      aperturaPendiente: { cashStationId: 'station-b', localStationKey: 'local:station-b' },
      isCloudCash: false,
      financialCode: null
    });
    const staffTurn = session('staff-local-turn', '2026-12-26T11:00:00.000Z', 'Personal');
    fx.readClosedMovements.mockImplementation((id) => id
      ? { movements: [{ id: 'staff-current-row', tipo: 'entrada', monto: '18', concepto: 'Movimiento del nuevo contexto' }], historyCoverage: { complete: true } }
      : { sessions: [staffTurn], historyCoverage: { complete: true, omittedCount: 0 } });
    await act(async () => {
      view.rerender(<MemoryRouter initialEntries={['/caja']}><CajaPage /></MemoryRouter>);
      fx.runtimeListeners.forEach((listener) => listener(fx.runtime));
    });

    openMovements();
    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    expect(await screen.findByText('Movimiento del nuevo contexto')).toBeVisible();
    await act(async () => {
      requestA.resolve(cloudResponse([cloudSession('admin-cloud-turn', '2026-12-24T11:00:00.000Z', 'Administradora', [
        { id: 'old-context-row', tipo: 'entrada', monto: '99', concepto: 'Respuesta del contexto anterior' }
      ])]));
      await requestA.promise;
    });
    expect(screen.getByText('Movimiento del nuevo contexto')).toBeVisible();
    expect(screen.queryByText('Respuesta del contexto anterior')).not.toBeInTheDocument();
    expect(screen.queryByText('Movimiento del contexto anterior')).not.toBeInTheDocument();
    expect(fx.readCashHistory).toHaveBeenCalledTimes(1);
  });

  it('resets the historical pane when the actor, business, station or authority context changes', async () => {
    const adminTurn = session('admin-turn', '2026-12-20T11:00:00.000Z', 'Administradora');
    let resolveAdminMovement;
    fx.readClosedMovements.mockImplementation((id) => id
      ? new Promise((resolve) => { resolveAdminMovement = resolve; })
      : { sessions: [adminTurn], historyCoverage: { complete: true, omittedCount: 0 } });

    const view = renderPage();
    openMovements();
    fireEvent.click(screen.getByRole('button', { name: 'Turnos cerrados' }));
    await waitFor(() => expect(resolveAdminMovement).toBeTypeOf('function'));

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
    await act(async () => {
      resolveAdminMovement([{ id: 'old-admin-row', tipo: 'entrada', monto: '20', concepto: 'Histórico admin-turn' }]);
    });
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

describe('CajaPage business navigation', () => {
  const owner = { id: 'owner', status: 'open', actor_key: 'admin:a', expected_cash_total: '385' };
  const staff = { id: 'other', status: 'open', device_role: 'staff', responsible_name: 'Staff QA',
    sales_total: '15', expected_cash_total: '12' };
  const setup = (overrides = {}) => {
    fx.hook = makeState({
      isCloudCash: true, adminContextCurrent: true, adminCoverage: true,
      cajaActual: owner, adminCashSessions: [owner, staff],
      sincronizarEstadoCaja: vi.fn().mockResolvedValue({ success: true, stateKnown: true, cashSession: owner }),
      ...overrides
    });
    const view = renderPage();
    expect(screen.queryByText('Staff QA')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Negocio' }));
    return (changes) => {
      Object.assign(fx.hook, changes);
      view.rerender(<MemoryRouter initialEntries={['/caja']}><CajaPage /></MemoryRouter>);
    };
  };

  it('updates cards and total together and revokes access while the old data is still supplied', async () => {
    const update = setup();
    expect(await screen.findByText('$397.00')).toBeVisible();
    expect(screen.getByText('$385.00')).toBeVisible();
    expect(screen.getByText('$12.00')).toBeVisible();
    expect(screen.getAllByRole('button', { name: 'Revisar' })).toHaveLength(2);
    update({ adminCashSessions: [owner, { ...staff, expected_cash_total: null }] });
    expect(screen.getByText('Total no disponible')).toBeVisible();
    expect(screen.getByText('$385.00')).toBeVisible();
    update({ adminCashSessions: [owner] });
    expect(screen.getAllByText('$385.00')).toHaveLength(2);
    expect(screen.queryByText('Staff QA')).toBeNull();
    fx.runtime = { ...fx.runtime, generation: 2, actorKey: 'staff:b', actorType: 'staff' };
    update({ adminCashSessions: [owner, staff] });
    expect(screen.queryByRole('tab', { name: 'Negocio' })).toBeNull();
    expect(screen.queryByText('Staff QA')).toBeNull();
  });

  it('shows a terminal first-read error and recovers through CajaPage retry', async () => {
    const stationId = 'cash_station_device_550e8400-e29b-41d4-a716-446655440000';
    const mode = {
      cloudEnabled: true, online: true, readOnly: false, stateKnown: false, networkUnavailable: false,
      licenseKey: 'business-a', licenseDetails: { license_id: 'business-a' }, authority: 'cloud',
      actor: { actorKey: 'admin:a', actorType: 'admin', isStaff: false, responsibleName: 'Propietaria' }
    };
    const ownerRow = {
      id: 'owner-retry', status: 'open', actor_key: 'admin:a', cash_station_id: stationId,
      license_id: 'business-a', expected_cash_total: '385.00', total_teorico_cloud: '385.00'
    };
    fx.useRealCaja = true;
    fx.cashMode = mode;
    fx.getCurrentCashSession.mockRejectedValueOnce(new Error('falló la primera lectura'))
      .mockResolvedValueOnce({
        success: true, readOnly: false, stateKnown: true, networkUnavailable: false,
        cashSession: ownerRow, cashSessions: [ownerRow], adminOpenSessions: [ownerRow],
        response: { admin_open_sessions: [ownerRow] }, cashStationId: stationId, actor: mode.actor,
        mode: { ...mode, stateKnown: true }, totals: { ventasContado: '385.00', abonosFiado: '0' }, movements: []
      });

    renderPage();

    expect(await screen.findByRole('alert')).toHaveTextContent('falló la primera lectura');
    expect(screen.queryByText('Sincronizando caja inteligente...')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: 'Negocio' })).toBeVisible();
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(fx.getCurrentCashSession.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('keeps individual business details but withholds a total without explicit authoritative stateKnown', async () => {
    const stationId = 'cash_station_device_550e8400-e29b-41d4-a716-446655440000';
    const mode = {
      cloudEnabled: true, online: true, readOnly: false, stateKnown: true, networkUnavailable: false,
      licenseKey: 'business-a', licenseDetails: { license_id: 'business-a' }, authority: 'cloud',
      actor: { actorKey: 'admin:a', actorType: 'admin', isStaff: false, responsibleName: 'Propietaria' }
    };
    const ownerRow = {
      id: 'owner-no-state-known', status: 'open', actor_key: 'admin:a', cash_station_id: stationId,
      license_id: 'business-a', responsible_name: 'Propietaria', expected_cash_total: '385.00', total_teorico_cloud: '385.00'
    };
    const staffRow = {
      id: 'staff-no-state-known', status: 'open', actor_key: 'staff:qa', device_role: 'staff', staff_user_id: 'qa',
      cash_station_id: stationId, license_id: 'business-a', responsible_name: 'Staff QA',
      expected_cash_total: '12.00', total_teorico_cloud: '12.00', sales_total: '15.00'
    };
    fx.useRealCaja = true;
    fx.cashMode = mode;
    fx.getCurrentCashSession.mockResolvedValue({
      success: true, readOnly: false, networkUnavailable: false,
      cashSession: ownerRow, cashSessions: [ownerRow], adminOpenSessions: [ownerRow, staffRow],
      response: { admin_open_sessions: [ownerRow, staffRow] }, cashStationId: stationId, actor: mode.actor,
      mode, totals: { ventasContado: '385.00', abonosFiado: '0' }, movements: []
    });

    renderPage();
    await screen.findByRole('tab', { name: 'Negocio' }, { timeout: 5_000 });
    // CajaPage applies its first-read section context after the business tab appears.
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 0)); });
    fireEvent.click(screen.getByRole('tab', { name: 'Negocio' }));

    expect(await screen.findByText('Total no disponible', {}, { timeout: 5_000 })).toBeVisible();
    expect(screen.getByText('Propietaria')).toBeVisible();
    expect(screen.getByText('Staff QA')).toBeVisible();
    expect(screen.getByText('$385.00')).toBeVisible();
    expect(screen.getByText('$12.00')).toBeVisible();
    expect(screen.queryByText('$397.00')).not.toBeInTheDocument();
  });

  it('normalizes real repository rows through useCaja and shows the consolidated total after opening Negocio', async () => {
    const stationId = 'cash_station_device_550e8400-e29b-41d4-a716-446655440000';
    const mode = {
      cloudEnabled: true,
      online: true,
      readOnly: false,
      stateKnown: false,
      networkUnavailable: false,
      licenseKey: 'business-a',
      licenseDetails: { license_id: 'business-a' },
      authority: 'cloud',
      actor: { actorKey: 'admin:a', actorType: 'admin', isStaff: false, responsibleName: 'Propietaria' }
    };
    const ownerRow = {
      id: 'owner-cash', status: ' OPEN ', estado: 'abierta', actor_key: 'admin:a', actorKey: 'admin:a',
      cash_station_id: stationId, cashStationId: stationId, license_id: 'business-a',
      expected_cash_total: '385.00', total_teorico_cloud: '385.00',
      monto_inicial: '0', ventas_efectivo: '385.00', entradas_efectivo: '10.00', salidas_efectivo: '10.00'
    };
    const staffRow = {
      id: 'staff-cash', status: ' open ', actor_key: 'staff:qa', device_role: 'staff', staff_user_id: 'qa',
      cash_station_id: stationId, license_id: 'business-a', responsible_name: 'Staff QA',
      expected_cash_total: '12.00', total_teorico_cloud: '12.00', sales_total: '15.00'
    };
    fx.useRealCaja = true;
    fx.cashMode = mode;
    fx.getCurrentCashSession.mockResolvedValue({
      success: true,
      readOnly: false,
      stateKnown: true,
      networkUnavailable: false,
      cashSession: ownerRow,
      stationOpenCashSession: ownerRow,
      financialStatus: 'OWN_SESSION_OPEN',
      stationFinancialStatus: 'OWN_SESSION_OPEN',
      cashSessions: [ownerRow],
      adminOpenSessions: [ownerRow, staffRow],
      response: { admin_open_sessions: [ownerRow, staffRow] },
      cashStationId: stationId,
      actor: mode.actor,
      mode: { ...mode, stateKnown: true },
      totals: { ventasContado: '385.00', abonosFiado: '0' },
      movements: []
    });

    renderPage();
    const businessTab = await screen.findByRole('tab', { name: 'Negocio' });
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(businessTab);

    await waitFor(() => {
      expect(businessTab).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByText('$397.00')).toBeVisible();
      expect(screen.getByText('Efectivo esperado del negocio')).toBeVisible();
      expect(screen.getByText('$385.00')).toBeVisible();
      expect(screen.getByText('$12.00')).toBeVisible();
      expect(screen.getByText('Staff QA')).toBeVisible();
      expect(screen.queryByText('$400.00')).not.toBeInTheDocument();
    });
    expect(fx.getCurrentCashSession).toHaveBeenCalled();
  });

  it('keeps individual rows visible but withholds the total when the station read is newer than the administrative list', async () => {
    const stationId = 'cash_station_device_550e8400-e29b-41d4-a716-446655440000';
    const mode = {
      cloudEnabled: true, online: true, readOnly: false, stateKnown: false, networkUnavailable: false,
      licenseKey: 'business-a', licenseDetails: { license_id: 'business-a' }, authority: 'cloud',
      actor: { actorKey: 'admin:a', actorType: 'admin', isStaff: false, responsibleName: 'Propietaria' }
    };
    const ownerV4 = {
      id: 'owner-station-race', status: 'open', server_version: 4, actor_key: 'admin:a',
      cash_station_id: stationId, license_id: 'business-a', responsible_name: 'Propietaria',
      expected_cash_total: '100.00', total_teorico_cloud: '100.00'
    };
    const ownerV5 = { ...ownerV4, server_version: 5, expected_cash_total: '120.00', total_teorico_cloud: '120.00' };
    const staff = {
      id: 'staff-station-race', status: 'open', actor_key: 'staff:qa', device_role: 'staff', staff_user_id: 'qa',
      cash_station_id: stationId, license_id: 'business-a', responsible_name: 'Staff QA',
      expected_cash_total: '12.00', total_teorico_cloud: '12.00', sales_total: '15.00'
    };
    fx.useRealCaja = true;
    fx.cashMode = mode;
    fx.getCurrentCashSession.mockResolvedValue({
      success: true, readOnly: false, stateKnown: true, networkUnavailable: false,
      financialStatus: 'OWN_SESSION_OPEN', financialState: { status: 'OWN_SESSION_OPEN', stateKnown: true },
      stationFinancialStatus: 'OWN_SESSION_OPEN',
      cashSession: ownerV4, stationOpenCashSession: ownerV5, cashSessions: [ownerV4],
      adminOpenSessions: [ownerV4, staff], response: { admin_open_sessions: [ownerV4, staff] },
      cashStationId: stationId, actor: mode.actor, mode: { ...mode, stateKnown: true },
      totals: { ventasContado: '100.00', abonosFiado: '0' }, movements: []
    });

    renderPage();
    fireEvent.click(await screen.findByRole('tab', { name: 'Negocio' }));

    expect(await screen.findByText('Total no disponible')).toBeVisible();
    expect(screen.getByText('Propietaria')).toBeVisible();
    expect(screen.getByText('Staff QA')).toBeVisible();
    expect(screen.getByText('$100.00')).toBeVisible();
    expect(screen.getByText('$12.00')).toBeVisible();
    expect(screen.queryByText('$112.00')).not.toBeInTheDocument();
    expect(screen.queryByText('Sin cajas abiertas')).not.toBeInTheDocument();
    // CajaPage keeps its existing startup and section-context reads; the pure coverage check adds no third read.
    expect(fx.getCurrentCashSession).toHaveBeenCalledTimes(2);
  });

  it('does not show an empty-business message when the station read reports an unlisted open session', async () => {
    const stationId = 'cash_station_device_550e8400-e29b-41d4-a716-446655440000';
    const mode = {
      cloudEnabled: true, online: true, readOnly: false, stateKnown: false, networkUnavailable: false,
      licenseKey: 'business-a', licenseDetails: { license_id: 'business-a' }, authority: 'cloud',
      actor: { actorKey: 'admin:a', actorType: 'admin', isStaff: false, responsibleName: 'Propietaria' }
    };
    const stationSession = {
      id: 'station-only-open', status: 'open', actor_key: 'admin:a', cash_station_id: stationId,
      license_id: 'business-a', expected_cash_total: '100.00', total_teorico_cloud: '100.00'
    };
    fx.useRealCaja = true;
    fx.cashMode = mode;
    fx.getCurrentCashSession.mockResolvedValue({
      success: true, readOnly: false, stateKnown: true, networkUnavailable: false,
      financialStatus: 'OWN_SESSION_OPEN', financialState: { status: 'OWN_SESSION_OPEN', stateKnown: true },
      stationFinancialStatus: 'OWN_SESSION_OPEN',
      cashSession: null, stationOpenCashSession: stationSession, cashSessions: [],
      adminOpenSessions: [], response: { admin_open_sessions: [] }, cashStationId: stationId,
      actor: mode.actor, mode: { ...mode, stateKnown: true },
      totals: { ventasContado: '0', abonosFiado: '0' }, movements: []
    });

    renderPage();
    fireEvent.click(await screen.findByRole('tab', { name: 'Negocio' }));

    expect(await screen.findByText('Total no disponible')).toBeVisible();
    expect(screen.queryByText('Sin cajas abiertas')).not.toBeInTheDocument();
    expect(screen.getByText(/Información incompleta o pendiente de verificación/)).toBeVisible();
  });

  it('keeps individual valid details but withholds the total when a source row is discarded', async () => {
    const stationId = 'cash_station_device_550e8400-e29b-41d4-a716-446655440000';
    const mode = {
      cloudEnabled: true, online: true, readOnly: false, stateKnown: false, networkUnavailable: false,
      licenseKey: 'business-a', licenseDetails: { license_id: 'business-a' }, authority: 'cloud',
      actor: { actorKey: 'admin:a', actorType: 'admin', isStaff: false, responsibleName: 'Propietaria' }
    };
    const ownerRow = {
      id: 'owner-cash', status: 'open', actor_key: 'admin:a', cash_station_id: stationId,
      license_id: 'business-a', responsible_name: 'Propietaria', expected_cash_total: '385.00', total_teorico_cloud: '385.00'
    };
    const discardedStaff = {
      id: 'staff-cash-unknown', status: 'unknown', actor_key: 'staff:qa', device_role: 'staff', staff_user_id: 'qa',
      cash_station_id: stationId, license_id: 'business-a', responsible_name: 'Staff QA', expected_cash_total: '12.00'
    };
    fx.useRealCaja = true;
    fx.cashMode = mode;
    fx.getCurrentCashSession.mockResolvedValue({
      success: true, readOnly: false, stateKnown: true, networkUnavailable: false,
      cashSession: ownerRow, stationOpenCashSession: ownerRow, financialStatus: 'OWN_SESSION_OPEN',
      stationFinancialStatus: 'OWN_SESSION_OPEN',
      cashSessions: [ownerRow], adminOpenSessions: [ownerRow, discardedStaff],
      response: { admin_open_sessions: [ownerRow, discardedStaff] }, cashStationId: stationId,
      actor: mode.actor, mode: { ...mode, stateKnown: true }, totals: { ventasContado: '385', abonosFiado: '0' }, movements: []
    });

    renderPage();
    const businessTab = await screen.findByRole('tab', { name: 'Negocio' });
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(businessTab);

    await waitFor(() => {
      expect(businessTab).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByText('Total no disponible')).toBeVisible();
      expect(screen.getByText('Propietaria')).toBeVisible();
      expect(screen.getByText('$385.00')).toBeVisible();
      expect(screen.queryByText('Staff QA')).not.toBeInTheDocument();
      expect(screen.queryByText('$12.00')).not.toBeInTheDocument();
      expect(screen.queryByText('$397.00')).not.toBeInTheDocument();
    });
  });

  it('does not leave CajaPage loading when the previous generation resolves after the new one', async () => {
    const stationId = 'cash_station_device_550e8400-e29b-41d4-a716-446655440000';
    const mode = {
      cloudEnabled: true, online: true, readOnly: false, stateKnown: false, networkUnavailable: false,
      licenseKey: 'business-a', licenseDetails: { license_id: 'business-a' }, authority: 'cloud',
      actor: { actorKey: 'admin:a', actorType: 'admin', isStaff: false, responsibleName: 'Propietaria' }
    };
    const pendingA = deferred();
    const aOwner = {
      id: 'owner-a', status: 'open', actor_key: 'admin:a', cash_station_id: stationId,
      license_id: 'business-a', expected_cash_total: '1.00'
    };
    const bOwner = {
      id: 'owner-b', status: 'open', actor_key: 'admin:a', cash_station_id: stationId,
      license_id: 'business-a', expected_cash_total: '385.00'
    };
    const bStaff = {
      id: 'staff-b', status: 'open', actor_key: 'staff:qa', device_role: 'staff', staff_user_id: 'qa',
      cash_station_id: stationId, license_id: 'business-a', expected_cash_total: '12.00', sales_total: '15.00'
    };
    const response = (cashSession, rows) => ({
      success: true, readOnly: false, stateKnown: true, networkUnavailable: false,
      cashSession, stationOpenCashSession: cashSession, financialStatus: 'OWN_SESSION_OPEN',
      stationFinancialStatus: 'OWN_SESSION_OPEN',
      cashSessions: [cashSession], adminOpenSessions: rows,
      response: { admin_open_sessions: rows }, cashStationId: stationId, actor: mode.actor,
      mode: { ...mode, stateKnown: true }, totals: { ventasContado: '385.00', abonosFiado: '0' }, movements: []
    });
    fx.useRealCaja = true;
    fx.cashMode = mode;
    let readCount = 0;
    fx.getCurrentCashSession.mockImplementation(() => {
      readCount += 1;
      return readCount === 1 ? pendingA.promise : Promise.resolve(response(bOwner, [bOwner, bStaff]));
    });
    const view = renderPage();
    await waitFor(() => expect(fx.getCurrentCashSession).toHaveBeenCalledTimes(1));

    fx.runtime = { ...fx.runtime, generation: 2, sessionId: 'session-admin-b' };
    await act(async () => {
      view.rerender(<MemoryRouter initialEntries={['/caja']}><CajaPage /></MemoryRouter>);
      fx.runtimeListeners.forEach((listener) => listener(fx.runtime));
    });
    const businessTab = await screen.findByRole('tab', { name: 'Negocio' });
    fireEvent.click(businessTab);
    expect(await screen.findByText('$397.00')).toBeVisible();

    const readsBeforeLateA = fx.getCurrentCashSession.mock.calls.length;
    await act(async () => pendingA.resolve(response(aOwner, [aOwner])));
    expect(screen.getByText('$397.00')).toBeVisible();
    expect(screen.queryByText('$1.00')).not.toBeInTheDocument();
    expect(screen.getByText('$385.00')).toBeVisible();
    expect(screen.getByText('$12.00')).toBeVisible();
    expect(fx.getCurrentCashSession).toHaveBeenCalledTimes(readsBeforeLateA);
  });

  it('does not surface an opening result after the Caja presentation context changes', async () => {
    const pendingOpen = deferred();
    fx.showOpeningAction = true;
    fx.hook = makeState({
      isCloudCash: true,
      isCloudCashReadOnly: false,
      adminContextCurrent: true,
      estadoCaja: 'needs_opening',
      cajaActual: null,
      abrirCaja: vi.fn(() => pendingOpen.promise)
    });
    const view = renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Start Caja opening' }));
    expect(fx.openActionPromise).toBeTruthy();

    fx.runtime = { ...fx.runtime, generation: 2, sessionId: 'session-admin-b' };
    fx.hook = makeState({
      isCloudCash: true,
      isCloudCashReadOnly: false,
      adminContextCurrent: true,
      estadoCaja: 'needs_opening',
      cajaActual: null
    });
    await act(async () => {
      view.rerender(<MemoryRouter initialEntries={['/caja']}><CajaPage /></MemoryRouter>);
      fx.runtimeListeners.forEach((listener) => listener(fx.runtime));
    });

    await act(async () => {
      pendingOpen.resolve(true);
      await fx.openActionPromise;
    });
    expect(fx.openResult).toBeUndefined();
    expect(screen.queryByText(/No se pudo abrir la caja/)).not.toBeInTheDocument();
  });

  it('suppresses a legacy adoption prompt result after the administrator context changes', async () => {
    const pendingConfirmation = deferred();
    const legacySession = {
      id: 'legacy-a', status: 'open', expected_cash_total: '30.00',
      actor_key: 'admin:old', cash_station_id: 'station-a', responsible_name: 'Admin anterior'
    };
    fx.showLegacyAction = true;
    fx.showConfirmModal.mockReturnValue(pendingConfirmation.promise);
    const adoptA = vi.fn().mockResolvedValue({ success: false, message: 'error from actor A' });
    fx.hook = makeState({
      isCloudCash: true,
      isCloudCashReadOnly: false,
      adminContextCurrent: true,
      legacyAdminCashSessions: [legacySession],
      adoptarCajaLegacy: adoptA
    });
    const view = renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Adopt legacy Caja' }));
    expect(fx.showConfirmModal).toHaveBeenCalledTimes(1);

    fx.runtime = { ...fx.runtime, generation: 2, sessionId: 'session-admin-b' };
    fx.hook = makeState({
      isCloudCash: true,
      isCloudCashReadOnly: false,
      adminContextCurrent: true,
      legacyAdminCashSessions: []
    });
    await act(async () => {
      view.rerender(<MemoryRouter initialEntries={['/caja']}><CajaPage /></MemoryRouter>);
      fx.runtimeListeners.forEach((listener) => listener(fx.runtime));
    });

    await act(async () => {
      pendingConfirmation.resolve(true);
      await fx.adoptionActionPromise;
    });
    expect(adoptA).not.toHaveBeenCalled();
    expect(fx.showMessageModal).not.toHaveBeenCalled();
  });

  it('coordinates the diagnostic with the pending balance and the existing verification', async () => {
    const pending = deferred();
    setup({ sincronizarEstadoCaja: vi.fn().mockReturnValue(pending.promise) });
    expect(await screen.findByText('Diagnóstico de operaciones')).toBeVisible();
    expect(screen.queryByText('Operaciones financieras al día')).toBeNull();
    expect(screen.getByText('Total no disponible')).toBeVisible();
    await act(async () => pending.resolve({ success: true, stateKnown: true, cashSession: owner }));
    expect(await screen.findByText('Operaciones financieras al día')).toBeVisible();
    expect(screen.getByText('$397.00')).toBeVisible();
  });

  it('distinguishes empty and missing coverage before opening', async () => {
    const update = setup({ estadoCaja: 'needs_opening', cajaActual: null, adminCashSessions: [staff] });
    expect(await screen.findAllByText('$12.00')).toHaveLength(2);
    update({ adminCashSessions: [], adminCoverage: false });
    expect(screen.getByText('Total no disponible')).toBeVisible();
    expect(screen.queryByText('Sin cajas abiertas')).toBeNull();
    update({ adminCoverage: true });
    expect(screen.getByText('Sin cajas abiertas')).toBeVisible();
  });
});
