// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixtures = vi.hoisted(() => ({
  hookState: null,
  showMessage: vi.fn(),
  closeAdmin: vi.fn(),
  ownerClose: vi.fn(),
  setBackupLoading: vi.fn(),
  canAccessBackup: true,
  driveSession: { accessToken: null, expiresAt: null, connected: false },
  actorRuntime: null,
  actorListeners: [],
  listCashIntents: vi.fn(),
  scanCashIntents: vi.fn(),
  getCashIntentDiagnostic: vi.fn(),
  getCashIntentByIdempotencyKey: vi.fn(),
  entryCloseCallbacks: [],
  currentCashSessionId: 'cash-own-test-0'
}));

vi.mock('../../hooks/useCaja', () => ({ useCaja: () => fixtures.hookState }));
vi.mock('../../services/auth/actorRuntimeController', () => ({
  actorRuntimeController: {
    subscribe: (listener) => {
      fixtures.actorListeners.push(listener);
      return () => { fixtures.actorListeners = fixtures.actorListeners.filter((entry) => entry !== listener); };
    },
    getState: () => fixtures.actorRuntime,
    capture: () => {
      const snapshot = {
        ...fixtures.actorRuntime,
        tenant: { ...fixtures.actorRuntime.tenant }
      };
      return {
        ...snapshot,
        assertCurrent: () => {
          const current = fixtures.actorRuntime;
          if (current.generation !== snapshot.generation
            || current.actorKey !== snapshot.actorKey
            || current.sessionId !== snapshot.sessionId
            || current.tenant.opaqueId !== snapshot.tenant.opaqueId
            || current.tenant.databaseName !== snapshot.tenant.databaseName
            || current.tenant.generation !== snapshot.tenant.generation) {
            throw new Error('ACTOR_CONTEXT_CHANGED');
          }
        }
      };
    }
  }
}));
vi.mock('../../services/financial/financialIntentLedger', () => ({
  getFinancialIntentByIdempotencyKey: (...args) => fixtures.getCashIntentByIdempotencyKey(...args)
}));
vi.mock('../../services/financial/financialIntentObservability', () => ({
  getFinancialIntentDiagnostic: (...args) => fixtures.getCashIntentDiagnostic(...args),
  scanCashMovementPreflight: (...args) => fixtures.scanCashIntents(...args)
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
vi.mock('../../hooks/useRecentActivity', () => ({
  useRecentActivity: () => ({ lastActivity: null, isActive: true })
}));
vi.mock('../../store/useAppStore', () => ({
  useAppStore: (selector) => selector({
    isBackupLoading: false,
    setBackupLoading: fixtures.setBackupLoading,
    driveAccessToken: fixtures.driveSession.accessToken,
    driveTokenExpiresAt: fixtures.driveSession.expiresAt,
    isDriveConnected: fixtures.driveSession.connected,
    needsDriveReauth: false,
    markDriveNeedsReauth: vi.fn()
  })
}));
vi.mock('../../services/utils', () => ({
  showConfirmModal: vi.fn(),
  showMessageModal: (...args) => fixtures.showMessage(...args)
}));
vi.mock('../../services/dataTransfer', () => ({
  downloadBackupSmart: vi.fn(),
  BACKUP_ABORT_REASON: 'aborted',
  BACKUP_WARNING_BLOB_PERF: 'blob-performance',
  BACKUP_WARNING_PARTIAL_COVERAGE: 'PARTIAL_COVERAGE'
}));
vi.mock('../../services/backup/backupManager', () => ({
  backupManager: { backup: vi.fn().mockResolvedValue({ success: true, fileName: 'cash-close.lzbk' }) }
}));
vi.mock('../../services/auth/useSettingsAccess', () => ({
  useSettingsAccess: () => ({ canAccessSection: (section) => section === 'backup' && fixtures.canAccessBackup })
}));
vi.mock('../../services/googleDriveService', () => ({ uploadBackup: vi.fn() }));
vi.mock('../../services/Logger', () => ({ default: { error: vi.fn(), warn: vi.fn() } }));
vi.mock('../../services/cash/businessCashSummary', () => ({
  canShowBusinessCashSummary: () => false,
  getCashSessionAge: () => ({ level: 'normal', label: 'Abierta hace 1 h' }),
  getCashSessionStationLabel: () => 'Estación financiera sin nombre',
  isOpenBusinessCashSession: () => false
}));
vi.mock('../../services/cash/cashSessionAgeAttention', () => ({
  getCashSessionAttentionDomId: (id) => 'cash-session-attention-' + String(id),
  getCashSessionAttentionTargetId: (session) => session?.id || null,
  getNextCashSessionAgeTransitionAt: () => null
}));
vi.mock('../../services/cash/cashDeviceLabel', () => ({ buildLegacyCashAdoptionConfirmation: () => '' }));

vi.mock('../../components/common/AuditModal', () => ({
  default: ({ show, onConfirmAudit }) => show ? (
    <div role="dialog" aria-label="Corte de caja del propietario">
      <button type="button" onClick={() => onConfirmAudit('100', '0', '')}>Confirmar cierre local</button>
    </div>
  ) : null
}));

vi.mock('../../components/caja/modals', () => ({
  EditInitialModal: () => null,
  CashAdjustmentModal: ({ show, onConfirm, isDisabled, operationMessage, operationMessageType, onReviewFinancialStatus, onRetryCashVerification }) => show ? (
    <div role="dialog" aria-label="Ajuste de caja">
      {operationMessage && <p role={['pending', 'refresh'].includes(operationMessageType) ? 'alert' : 'status'}>{operationMessage}</p>}
      {operationMessageType === 'pending' && <button type="button" onClick={onReviewFinancialStatus}>Revisar diagnóstico financiero</button>}
      {operationMessageType === 'refresh' && <button type="button" onClick={onRetryCashVerification}>Reintentar verificación de Caja</button>}
      <button type="button" disabled={isDisabled} onClick={() => onConfirm('125', 'Conteo de prueba')}>Enviar ajuste</button>
    </div>
  ) : null,
  CashEntryModal: ({ show, onClose, onSubmit, isDisabled, operationMessage, operationMessageType, onReviewFinancialStatus, onRetryCashVerification }) => {
    if (show) fixtures.entryCloseCallbacks.push(onClose);
    return show ? (
      <div role="dialog" aria-label="Registrar entrada">
        <form aria-label="Formulario de entrada" onSubmit={onSubmit}>
          <input name="entrada-monto-input" aria-label="Monto de entrada" defaultValue="25" />
          <input name="entrada-concepto-input" aria-label="Concepto de entrada" defaultValue="Cambio" />
          {operationMessage && <p role={['pending', 'refresh'].includes(operationMessageType) ? 'alert' : 'status'}>{operationMessage}</p>}
          {operationMessageType === 'pending' && <button type="button" onClick={onReviewFinancialStatus}>Revisar diagnóstico financiero</button>}
          {operationMessageType === 'refresh' && <button type="button" onClick={onRetryCashVerification}>Reintentar verificación de Caja</button>}
          <button type="submit" disabled={isDisabled}>Guardar entrada</button>
          <button type="button" onClick={onClose}>Cerrar entrada</button>
        </form>
      </div>
    ) : null;
  },
  CashExitModal: ({ show, onClose, onSubmit, isDisabled, operationMessage, operationMessageType, onReviewFinancialStatus, onRetryCashVerification }) => show ? (
    <div role="dialog" aria-label="Registrar salida">
      <form aria-label="Formulario de salida" onSubmit={onSubmit}>
        <input name="salida-monto-input" aria-label="Monto de salida" defaultValue="25" />
        <input name="salida-concepto-input" aria-label="Concepto de salida" defaultValue="Gasto" />
        {operationMessage && <p role={['pending', 'refresh'].includes(operationMessageType) ? 'alert' : 'status'}>{operationMessage}</p>}
        {operationMessageType === 'pending' && <button type="button" onClick={onReviewFinancialStatus}>Revisar diagnóstico financiero</button>}
        {operationMessageType === 'refresh' && <button type="button" onClick={onRetryCashVerification}>Reintentar verificación de Caja</button>}
        <button type="submit" disabled={isDisabled}>Registrar salida</button>
        <button type="button" onClick={onClose}>Cerrar salida</button>
      </form>
    </div>
  ) : null,
  ResumenEstadisticoModal: () => null
}));

vi.mock('../../components/caja/sections', () => ({
  CajaStatusCard: () => null,
  CajaActionsCard: ({ onCorte, onEntrada, onSalida, onAjuste, isOperationLocked }) => (
    <div>
      <button type="button" onClick={onCorte} disabled={isOperationLocked}>Corte de caja</button>
      <button type="button" onClick={onEntrada} disabled={isOperationLocked}>Abrir entrada</button>
      <button type="button" onClick={onSalida} disabled={isOperationLocked}>Abrir salida</button>
      <button type="button" onClick={onAjuste} disabled={isOperationLocked}>Abrir ajuste</button>
    </div>
  ),
  CajaMovementsList: () => null,
  CajaHistoryList: () => null,
  CajaStaffAuditPanel: ({ onReviewSession }) => (
    <button type="button" onClick={() => onReviewSession({ id: 'cash-foreign-staff' })}>Revisar caja ajena</button>
  ),
  CajaBusinessCashSummary: () => null,
  CajaAdminCashAuditModal: ({ cashSessionId, onClose, cerrarCajaAdministrativamente }) => cashSessionId ? (
    <div role="dialog" aria-label="Auditoría administrativa">
      <span>Auditoría administrativa</span>
      <button
        type="button"
        onClick={async () => {
          const result = await cerrarCajaAdministrativamente({ cashSessionId });
          if (result?.success) onClose({ closed: true, cashSessionId });
        }}
      >
        Confirmar cierre administrativo
      </button>
    </div>
  ) : null,
  CajaOpeningPanel: () => null,
  CajaLegacyCashTransition: () => null,
  CajaPostDowngradeReconciliationPanel: () => null,
  FinancialDiagnosticsPanel: ({ onDiagnosticsRefreshed }) => (
    <button type="button" onClick={onDiagnosticsRefreshed}>Actualizar diagnóstico financiero</button>
  ),
  CajaSectionTabs: ({ sections = [], onChange }) => (
    <nav aria-label="Secciones de Caja">
      {sections.map((section) => (
        <button key={section.id} type="button" onClick={() => onChange(section.id)}>
          {`Abrir sección ${section.id}`}
        </button>
      ))}
    </nav>
  )
}));
vi.mock('../../components/caja/sections/CajaStaffAuditPanel.jsx', () => ({
  default: ({ onReviewSession }) => (
    <button type="button" onClick={() => onReviewSession({ id: 'cash-foreign-staff' })}>Revisar caja ajena</button>
  )
}));

import CajaPage, {
  getCashCloseBackupFailureMessage,
  isCashSessionOwnedByActor,
  updateCashMovementLockForAttempt
} from '../CajaPage';
import { backupManager } from '../../services/backup/backupManager';
import { uploadBackup } from '../../services/googleDriveService';

const cajaPageTree = (initialEntry = '/caja') => (
  <MemoryRouter initialEntries={[initialEntry]}>
    <Routes>
      <Route path="/caja" element={<CajaPage />} />
      <Route path="/configuracion" element={<div>Respaldos de configuración</div>} />
    </Routes>
  </MemoryRouter>
);
const renderCajaPage = (initialEntry = '/caja') => render(cajaPageTree(initialEntry));
const waitForCashPageReady = async () => {
  const entryButton = screen.queryByRole('button', { name: 'Abrir entrada' });
  const closeButton = screen.queryByRole('button', { name: 'Corte de caja' });
  if (entryButton) await waitFor(() => expect(entryButton).toBeEnabled());
  else if (closeButton) await waitFor(() => expect(closeButton).toBeEnabled());
};

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

const cashDiagnostic = (overrides = {}) => ({
  intentId: 'financial:v1:cash-movement-test',
  operationType: 'cash.movement',
  financialStatus: 'PENDING_RECEIPT',
  projectionStatus: 'PENDING',
  originActorKey: fixtures.actorRuntime.actorKey,
  originActorType: fixtures.actorRuntime.actorType,
  cashSessionId: fixtures.hookState?.cajaActual?.id || fixtures.currentCashSessionId,
  ...overrides
});

const cashIntent = (diagnostic, idempotencyKey) => ({
  id: diagnostic.intentId,
  idempotencyKey,
  operationType: diagnostic.operationType,
  cashSessionId: diagnostic.cashSessionId,
  originActorKey: diagnostic.originActorKey,
  originActorType: diagnostic.originActorType,
  originActorId: fixtures.actorRuntime.actorId,
  originTenantOpaqueId: fixtures.actorRuntime.tenant.opaqueId,
  originTenantDatabaseName: fixtures.actorRuntime.tenant.databaseName,
  originTenantGeneration: fixtures.actorRuntime.tenant.generation
});

const makeHookState = ({
  actorKey = 'admin:stable-admin',
  isStaff = false,
  isCloudCash = true,
  cajaActual = { id: fixtures.currentCashSessionId, actor_key: actorKey, estado: 'abierta', monto_inicial: '100', entradas_efectivo: '0', salidas_efectivo: '0' },
  estadoCaja = 'open',
  aperturaPendiente = null
} = {}) => {
  if (fixtures.actorRuntime && fixtures.actorRuntime.actorKey !== actorKey) {
    const [actorType, actorId] = actorKey.split(':');
    fixtures.actorRuntime = {
      ...fixtures.actorRuntime,
      actorType,
      actorId,
      actorKey,
      generation: fixtures.actorRuntime.generation + 1
    };
  }
  return ({
  cajaActual,
  historialCajas: [],
  movimientosCaja: [],
  isLoading: false,
  estadoCaja,
  aperturaPendiente,
  error: null,
  totalesTurno: { ventasContado: '0', abonosFiado: '0' },
  isCloudCash,
  isCloudCashReadOnly: false,
  cashActor: { actorKey, isStaff, responsibleName: isStaff ? 'Personal B' : 'Administradora A' },
  adminContextCurrent: true,
  adminCashSessions: [],
  legacyAdminCashSessions: [],
  listCashSessionsForAudit: vi.fn(),
  getCashSessionDetailForAudit: vi.fn(),
  cerrarCajaAdministrativamente: fixtures.closeAdmin,
  adoptarCajaLegacy: vi.fn(),
  abrirCaja: vi.fn(),
  ajustarMontoInicial: vi.fn(),
  realizarAuditoriaYCerrar: fixtures.ownerClose,
  registrarMovimiento: vi.fn().mockResolvedValue({ success: true }),
  calcularTotalTeorico: vi.fn().mockResolvedValue('100'),
  registrarAjusteCaja: vi.fn(),
  sincronizarEstadoCaja: vi.fn().mockImplementation(async () => ({
    success: true,
    stateKnown: true,
    cashSession: cajaActual,
    financialStatus: 'OPEN'
  })),
  obtenerResumenEstadistico: vi.fn(),
  descargarReporteCaja: vi.fn(),
  verificarExcesoLiquidez: vi.fn().mockResolvedValue(false),
  CAJA_CONFIG: { MAX_CASH_THRESHOLD: 50000 }
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  fixtures.currentCashSessionId = `cash-own-test-${Number(fixtures.currentCashSessionId.split('-').at(-1)) + 1}`;
  fixtures.actorRuntime = {
    status: 'granted',
    generation: 1,
    actorType: 'admin',
    actorId: 'stable-admin',
    actorKey: 'admin:stable-admin',
    sessionId: 'admin-session-a',
    tenant: { opaqueId: 'tenant-a', databaseName: 'db-a', generation: 1 },
    deviceRef: 'device-a'
  };
  fixtures.actorListeners = [];
  fixtures.entryCloseCallbacks = [];
  fixtures.listCashIntents.mockReset().mockResolvedValue([]);
  fixtures.scanCashIntents.mockReset().mockImplementation(async ({ actorHandle, cashSessionId }) => {
    const diagnostics = await fixtures.listCashIntents({ scope: 'attention', limit: 100, actorHandle });
    if (!Array.isArray(diagnostics)) throw new Error('READ_FAILED');
    const blocking = diagnostics.filter((item) => item.operationType === 'cash.movement'
      && item.originActorKey === actorHandle.actorKey && item.originActorType === actorHandle.actorType
      && item.cashSessionId === cashSessionId
      && !(item.financialStatus === 'ABORTED' || (item.financialStatus === 'COMPLETED' && ['APPLIED', 'NOT_REQUIRED'].includes(item.projectionStatus))));
    return { complete: true, ambiguous: false, moreBlocking: false, blocking };
  });
  fixtures.getCashIntentDiagnostic.mockReset().mockResolvedValue(null);
  fixtures.getCashIntentByIdempotencyKey.mockReset().mockResolvedValue(null);
  fixtures.closeAdmin.mockResolvedValue({ success: true });
  fixtures.ownerClose.mockResolvedValue({
    success: true,
    diferencia: '0',
    summary: {
      responsable: 'Administradora A',
      estacion: 'Mostrador 1',
      teorico: '140',
      contado: '140',
      diferencia: '0',
      fondoSiguiente: '50',
      comentarios: 'Conteo confirmado'
    }
  });
  fixtures.driveSession = { accessToken: null, expiresAt: null, connected: false };
  fixtures.canAccessBackup = true;
  backupManager.backup.mockReset().mockResolvedValue({ success: true, fileName: 'cash-close.lzbk' });
  uploadBackup.mockReset();
  fixtures.hookState = makeHookState();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('CajaPage cash close routing', () => {
  it('enables entries, exits, and close only after a clean preflight and verified Caja sync', async () => {
    renderCajaPage();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Abrir entrada' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Corte de caja' })).toBeEnabled();
    });
    expect(fixtures.hookState.sincronizarEstadoCaja).toHaveBeenCalledWith({ force: true });
  });

  it.each([
    {
      label: 'ambiguous evidence',
      result: () => ({ complete: true, ambiguous: true, moreBlocking: false, blocking: [] })
    },
    {
      label: 'a pending cash movement',
      result: () => ({
        complete: true,
        ambiguous: false,
        moreBlocking: false,
        blocking: [cashDiagnostic({ financialStatus: 'PENDING_RECEIPT', projectionStatus: 'PENDING' })]
      })
    }
  ])('keeps entry, exit, and close blocked for $label', async ({ result }) => {
    fixtures.scanCashIntents.mockResolvedValueOnce(result());
    renderCajaPage();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Abrir entrada' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Corte de caja' })).toBeDisabled();
    });
    expect(fixtures.hookState.sincronizarEstadoCaja).not.toHaveBeenCalledWith({ force: true });
  });

  it('keeps controls protected beyond five seconds and clears the delay on resolution', async () => {
    vi.useFakeTimers();
    try {
      const pending = deferred();
      fixtures.listCashIntents.mockReturnValue(pending.promise);
      const view = renderCajaPage();
      act(() => vi.advanceTimersByTime(4999));
      expect(screen.getByText('Verificación de Caja pendiente')).toBeVisible();
      act(() => vi.advanceTimersByTime(1));
      expect(screen.getByText('La verificación de Caja continúa')).toBeVisible();
      expect(screen.getByRole('button', { name: 'Corte de caja' })).toBeDisabled();
      await act(async () => pending.resolve([]));
      expect(screen.queryByText('La verificación de Caja continúa')).toBeNull();
      expect(screen.getByRole('button', { name: 'Corte de caja' })).toBeEnabled();
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('explains the protected wait while financial intents are being checked', async () => {
    const pending = deferred();
    fixtures.listCashIntents.mockReturnValue(pending.promise);
    renderCajaPage();
    expect(screen.getByText('Verificación de Caja pendiente')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Corte de caja' })).toBeDisabled();
    await act(async () => pending.resolve([]));
    await waitForCashPageReady();
    expect(screen.queryByText('Verificación de Caja pendiente')).not.toBeInTheDocument();
  });

  it('keeps initial preflight protection after a read error and releases after a complete retry', async () => {
    fixtures.listCashIntents.mockRejectedValueOnce(new Error('DEXIE_READ_FAILED'));
    renderCajaPage();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Reintentar verificación segura' })).toBeVisible();
    fixtures.listCashIntents.mockResolvedValue([]);
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar verificación segura' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeEnabled());
    expect(fixtures.hookState.sincronizarEstadoCaja).toHaveBeenCalledWith({ force: true });
  });

  it('keeps the preflight locked when coverage is incomplete, then retries to a verified release', async () => {
    fixtures.scanCashIntents.mockResolvedValueOnce({ complete: false, ambiguous: false, moreBlocking: false, blocking: [] });
    renderCajaPage();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir entrada' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Reintentar verificación segura' })).toBeVisible();
    fixtures.scanCashIntents.mockResolvedValueOnce({ complete: true, ambiguous: false, moreBlocking: false, blocking: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar verificación segura' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir entrada' })).toBeEnabled());
    expect(fixtures.hookState.sincronizarEstadoCaja).toHaveBeenCalledWith({ force: true });
  });

  it('keeps a known blocker through incomplete retry and releases only after a complete empty preflight', async () => {
    const blocker = cashDiagnostic({ financialStatus: 'PENDING_RECEIPT', projectionStatus: 'PENDING' });
    fixtures.scanCashIntents
      .mockResolvedValueOnce({ complete: true, ambiguous: false, moreBlocking: false, blocking: [blocker] })
      .mockResolvedValueOnce({ complete: false, ambiguous: false, moreBlocking: false, blocking: [] })
      .mockResolvedValueOnce({ complete: true, ambiguous: false, moreBlocking: false, blocking: [] });
    renderCajaPage();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeDisabled());
    expect(fixtures.hookState.sincronizarEstadoCaja).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar diagnóstico financiero' }));
    await waitFor(() => expect(fixtures.scanCashIntents).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeDisabled();
    expect(fixtures.hookState.sincronizarEstadoCaja).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar diagnóstico financiero' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeEnabled());
    expect(fixtures.hookState.sincronizarEstadoCaja).toHaveBeenCalledWith({ force: true });
  });

  it('sends one entry for repeated clicks while its response is delayed', async () => {
    const response = deferred();
    fixtures.hookState.registrarMovimiento.mockReturnValue(response.promise);
    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));

    const submit = screen.getByRole('button', { name: 'Guardar entrada' });
    fireEvent.click(submit);
    fireEvent.click(submit);

    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(1);
    expect(submit).toBeDisabled();
    expect(screen.getByRole('dialog', { name: 'Registrar entrada' })).toBeInTheDocument();

    await act(async () => response.resolve(true));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument());
  });

  it('does not let a stale entry close callback close a later form attempt', async () => {
    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Registrar entrada' })).toBeInTheDocument());
    const staleClose = fixtures.entryCloseCallbacks.at(-1);
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar entrada' }));
    expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Registrar entrada' })).toBeInTheDocument());
    await act(async () => staleClose());

    expect(screen.getByRole('dialog', { name: 'Registrar entrada' })).toBeInTheDocument();
  });

  it('opens, closes, and submits one identified entry through the keyboard shortcut', async () => {
    renderCajaPage();
    await waitForCashPageReady();

    fireEvent.keyDown(window, { key: 'E', ctrlKey: true, shiftKey: true });
    expect(screen.getByRole('dialog', { name: 'Registrar entrada' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar entrada' }));
    expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument();
    expect(fixtures.hookState.registrarMovimiento).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'E', ctrlKey: true, shiftKey: true });
    fireEvent.submit(screen.getByRole('form', { name: 'Formulario de entrada' }));
    await waitFor(() => expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(1));
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledWith(
      'entrada', '25', 'Cambio', { idempotencyKey: expect.any(String) }
    );
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument());
  });

  it('opens, closes, and submits one identified exit through the keyboard shortcut', async () => {
    renderCajaPage();
    await waitForCashPageReady();

    fireEvent.keyDown(window, { key: 'S', ctrlKey: true, shiftKey: true });
    expect(screen.getByRole('dialog', { name: 'Registrar salida' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar salida' }));
    expect(screen.queryByRole('dialog', { name: 'Registrar salida' })).not.toBeInTheDocument();
    expect(fixtures.hookState.registrarMovimiento).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'S', ctrlKey: true, shiftKey: true });
    fireEvent.submit(screen.getByRole('form', { name: 'Formulario de salida' }));
    await waitFor(() => expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(1));
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledWith(
      'salida', '25', 'Gasto', { idempotencyKey: expect.any(String) }
    );
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Registrar salida' })).not.toBeInTheDocument());
  });

  it.each([
    { authority: 'Local', isCloudCash: false, change: 'actor generation' },
    { authority: 'Cloud', isCloudCash: true, change: 'actor generation' },
    { authority: 'Local', isCloudCash: false, change: 'cash session' },
    { authority: 'Cloud', isCloudCash: true, change: 'cash session' }
  ])('keeps a late $authority entry result out of a new $change context', async ({ isCloudCash, change }) => {
    const response = deferred();
    fixtures.hookState = makeHookState({ isCloudCash });
    const originatingRegistrarMovimiento = fixtures.hookState.registrarMovimiento;
    originatingRegistrarMovimiento.mockReturnValue(response.promise);
    const view = renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    fireEvent.submit(screen.getByRole('form', { name: 'Formulario de entrada' }));
    expect(originatingRegistrarMovimiento).toHaveBeenCalledTimes(1);

    if (change === 'actor generation') {
      fixtures.actorRuntime = {
        ...fixtures.actorRuntime,
        generation: fixtures.actorRuntime.generation + 1,
        sessionId: 'admin-session-next'
      };
    } else {
      fixtures.hookState = makeHookState({
        isCloudCash,
        cajaActual: { id: 'cash-session-next', actor_key: 'admin:stable-admin', estado: 'abierta' }
      });
    }
    view.rerender(cajaPageTree());
    await act(async () => fixtures.actorListeners.forEach((listener) => listener()));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument());

    await act(async () => response.resolve({ success: true }));

    expect(fixtures.showMessage).not.toHaveBeenCalled();
    expect(originatingRegistrarMovimiento).toHaveBeenCalledTimes(1);
    if (change === 'cash session') expect(fixtures.hookState.registrarMovimiento).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeEnabled();
  });

  it.each([
    { authority: 'Local', isCloudCash: false },
    { authority: 'Cloud', isCloudCash: true }
  ])('shows the movement success message while the originating $authority context is still current', async ({ isCloudCash }) => {
    fixtures.hookState = makeHookState({ isCloudCash });
    renderCajaPage();
    await waitForCashPageReady();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    fireEvent.submit(screen.getByRole('form', { name: 'Formulario de entrada' }));

    await waitFor(() => expect(fixtures.showMessage).toHaveBeenCalledExactlyOnceWith(
      'Entrada registrada correctamente.', null, { type: 'success' }
    ));
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(1);
  });

  it('does not replace an open form identity or overlay it when the shortcut repeats', async () => {
    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    const originalClose = fixtures.entryCloseCallbacks.at(-1);

    fireEvent.keyDown(window, { key: 'S', ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(window, { key: 'E', ctrlKey: true, shiftKey: true });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: 'Registrar entrada' })).toBeVisible();
    expect(screen.queryByRole('dialog', { name: 'Registrar salida' })).not.toBeInTheDocument();

    await act(async () => originalClose());
    expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument();
    expect(fixtures.hookState.registrarMovimiento).not.toHaveBeenCalled();
  });

  it('sends one exit for repeated Enter submissions while its response is delayed', async () => {
    const response = deferred();
    fixtures.hookState.registrarMovimiento.mockReturnValue(response.promise);
    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Abrir salida' }));

    const form = screen.getByRole('form', { name: 'Formulario de salida' });
    fireEvent.submit(form);
    fireEvent.submit(form);

    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Registrar salida' })).toBeDisabled();
    expect(screen.getByRole('dialog', { name: 'Registrar salida' })).toBeInTheDocument();

    await act(async () => response.resolve(true));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Registrar salida' })).not.toBeInTheDocument());
  });

  it('keeps an in-flight movement locked when Caja unmounts and remounts', async () => {
    const response = deferred();
    fixtures.hookState.registrarMovimiento.mockReturnValue(response.promise);
    const view = renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    fireEvent.submit(screen.getByRole('form', { name: 'Formulario de entrada' }));
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Guardar entrada' })).toBeDisabled();

    view.unmount();
    renderCajaPage();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar diagnóstico financiero' }));
    expect(fixtures.getCashIntentDiagnostic).not.toHaveBeenCalled();
    expect(fixtures.listCashIntents).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: 'E', ctrlKey: true, shiftKey: true });
    expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument();
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(1);

    await act(async () => response.resolve({
      success: false,
      isFinancialOperationAmbiguous: true,
      financialStatus: 'PENDING_RECEIPT',
      financialIntentId: 'financial:v1:unmounted-entry'
    }));
    expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeDisabled();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Revisar diagnóstico financiero' })).toBeVisible());
  });

  it('sends one adjustment for repeated clicks while its response is delayed', async () => {
    const response = deferred();
    fixtures.hookState.registrarAjusteCaja.mockReturnValue(response.promise);
    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Abrir ajuste' }));

    const submit = screen.getByRole('button', { name: 'Enviar ajuste' });
    fireEvent.click(submit);
    fireEvent.click(submit);

    expect(fixtures.hookState.registrarAjusteCaja).toHaveBeenCalledTimes(1);
    expect(submit).toBeDisabled();
    expect(screen.getByRole('dialog', { name: 'Ajuste de caja' })).toBeInTheDocument();

    await act(async () => response.resolve({
      success: true, noChange: false, tipo: 'ajuste_entrada', monto_ajuste: '25'
    }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Ajuste de caja' })).not.toBeInTheDocument());
  });

  it('keeps a definitive rejection editable and retries a corrected entry with a new key', async () => {
    fixtures.hookState.registrarMovimiento
      .mockResolvedValueOnce({ success: false, definitive: true, code: 'CASH_MOVEMENT_AMOUNT_INVALID', message: 'Entrada rechazada.' })
      .mockResolvedValueOnce({ success: true });
    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar entrada' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Entrada rechazada.');
    expect(screen.getByRole('button', { name: 'Guardar entrada' })).toBeEnabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Monto de entrada' }), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar entrada' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument());

    expect(fixtures.hookState.registrarMovimiento).toHaveBeenNthCalledWith(1, 'entrada', '25', 'Cambio', {
      idempotencyKey: expect.any(String)
    });
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenNthCalledWith(2, 'entrada', '30', 'Cambio', {
      idempotencyKey: expect.any(String)
    });
    expect(fixtures.hookState.registrarMovimiento.mock.calls[0][3].idempotencyKey)
      .not.toBe(fixtures.hookState.registrarMovimiento.mock.calls[1][3].idempotencyKey);
  });

  it('keeps an ambiguous entry locked until the existing financial diagnostic confirms it', async () => {
    fixtures.hookState.registrarMovimiento.mockResolvedValue({
      success: false,
      isFinancialOperationAmbiguous: true,
      financialStatus: 'PENDING_RECEIPT',
      financialIntentId: 'financial:v1:ambiguous-entry'
    });
    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    const form = screen.getByRole('form', { name: 'Formulario de entrada' });
    fireEvent.submit(form);

    expect(await screen.findByRole('alert')).toHaveTextContent('No la vuelvas a enviar');
    expect(screen.getByRole('button', { name: 'Guardar entrada' })).toBeDisabled();
    fireEvent.submit(form);
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Revisar diagnóstico financiero' }));
    expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument();
    expect(screen.getByText('Movimiento pendiente de verificación')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeDisabled();
  });

  it('single-flights simultaneous recovery refreshes for the same movement attempt', async () => {
    const diagnosticResponse = deferred();
    const completed = cashDiagnostic({
      intentId: 'financial:v1:single-flight-entry',
      financialStatus: 'COMPLETED',
      projectionStatus: 'APPLIED'
    });
    fixtures.getCashIntentDiagnostic.mockReturnValue(diagnosticResponse.promise);
    fixtures.hookState.registrarMovimiento.mockResolvedValue({
      success: false,
      isFinancialOperationAmbiguous: true,
      financialStatus: 'PENDING_RECEIPT',
      financialIntentId: completed.intentId
    });
    renderCajaPage();
    await waitForCashPageReady();
    const cashRefreshCount = fixtures.hookState.sincronizarEstadoCaja.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    fireEvent.submit(screen.getByRole('form', { name: 'Formulario de entrada' }));
    await waitFor(() => expect(fixtures.getCashIntentDiagnostic).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getAllByRole('button', { name: 'Actualizar diagnóstico financiero' })[0]);
    expect(fixtures.getCashIntentDiagnostic).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Guardar entrada' })).toBeDisabled();

    await act(async () => diagnosticResponse.resolve(completed));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument());
    expect(fixtures.getCashIntentDiagnostic).toHaveBeenCalledTimes(1);
    expect(fixtures.hookState.sincronizarEstadoCaja).toHaveBeenCalledTimes(cashRefreshCount + 1);
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(1);
  });

  it('ignores a deferred attempt A response after attempt B owns the same lock scope', async () => {
    const locks = new Map();
    const scopeKey = 'same-actor-business-session';
    const attemptA = { attemptId: 'attempt-A', state: 'receipt_pending' };
    const attemptB = { attemptId: 'attempt-B', state: 'receipt_pending' };
    const response = deferred();

    expect(updateCashMovementLockForAttempt(locks, scopeKey, attemptA, null)).toBe(true);
    const lateUpdate = response.promise.then(() => updateCashMovementLockForAttempt(
      locks,
      scopeKey,
      { ...attemptA, state: 'recovery_completed' },
      'attempt-A'
    ));
    expect(updateCashMovementLockForAttempt(locks, scopeKey, null, 'attempt-A')).toBe(true);
    expect(updateCashMovementLockForAttempt(locks, scopeKey, attemptB, null)).toBe(true);

    response.resolve();
    expect(await lateUpdate).toBe(false);
    expect(locks.get(scopeKey)).toEqual(attemptB);
  });

  it('restores an unresolved FIN01 intent on load and keeps the lock across Caja sections', async () => {
    fixtures.listCashIntents.mockResolvedValue([cashDiagnostic({
      intentId: 'financial:v1:restored-after-reload',
      financialStatus: 'PENDING_RECEIPT',
      projectionStatus: 'PENDING'
    })]);
    renderCajaPage();

    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir entrada' })).toBeDisabled());
    expect(fixtures.listCashIntents).toHaveBeenCalledWith(expect.objectContaining({ scope: 'attention', limit: 100 }));
    fireEvent.click(screen.getByRole('button', { name: 'Abrir sección movimientos' }));
    fireEvent.click(screen.getByRole('button', { name: 'Abrir sección turno' }));
    expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeDisabled();
    expect(fixtures.hookState.registrarMovimiento).not.toHaveBeenCalled();
  });

  it('keeps movements blocked after reload until Caja state is verified', async () => {
    const startupRefresh = deferred();
    fixtures.hookState.sincronizarEstadoCaja
      .mockReturnValueOnce(startupRefresh.promise)
      .mockImplementation(async () => ({
        success: true,
        stateKnown: true,
        cashSession: fixtures.hookState.cajaActual,
        financialStatus: 'OPEN'
      }));
    renderCajaPage();

    expect(screen.getByRole('button', { name: 'Abrir entrada' })).toBeDisabled();
    await waitFor(() => expect(fixtures.listCashIntents).toHaveBeenCalledTimes(1));
    await act(async () => startupRefresh.resolve({
      success: false,
      stateKnown: false,
      networkUnavailable: true
    }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Caja no pudo verificar el saldo actualizado');
    expect(screen.getByRole('button', { name: 'Abrir entrada' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar verificación de Caja' }));

    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir entrada' })).toBeEnabled());
    expect(fixtures.hookState.sincronizarEstadoCaja).toHaveBeenCalledTimes(2);
    expect(fixtures.hookState.sincronizarEstadoCaja).toHaveBeenNthCalledWith(1, { force: true });
    expect(fixtures.hookState.sincronizarEstadoCaja).toHaveBeenNthCalledWith(2, { force: true });
    expect(fixtures.hookState.registrarMovimiento).not.toHaveBeenCalled();
  });

  it('keeps a confirmed entry locked when its local projection still needs recovery', async () => {
    fixtures.hookState.registrarMovimiento.mockResolvedValue({
      success: true,
      syncPending: true,
      financialStatus: 'COMPLETED',
      projectionStatus: 'FAILED',
      financialIntentId: 'financial:v1:confirmed-entry'
    });
    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar entrada' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('El movimiento se confirmó');
    expect(screen.getByRole('button', { name: 'Guardar entrada' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Revisar diagnóstico financiero' }));
    expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Abrir entrada' })).toBeDisabled();
    fireEvent.keyDown(window, { key: 'S', ctrlKey: true, shiftKey: true });
    expect(screen.queryByRole('dialog', { name: 'Registrar salida' })).not.toBeInTheDocument();
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(1);
  });

  it('recognizes a reconciled intent and clears its presentation before the next operation', async () => {
    fixtures.hookState = makeHookState({ actorKey: 'staff:recovery-actor', isStaff: true });
    const pending = cashDiagnostic({ intentId: 'financial:v1:reconciled-entry' });
    const reconciled = { ...pending, financialStatus: 'COMPLETED', projectionStatus: 'APPLIED' };
    fixtures.getCashIntentDiagnostic
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(reconciled);
    fixtures.hookState.registrarMovimiento
      .mockResolvedValueOnce({
        success: false,
        isFinancialOperationAmbiguous: true,
        financialStatus: 'PENDING_RECEIPT',
        financialIntentId: pending.intentId
      })
      .mockResolvedValueOnce({ success: true });
    fixtures.hookState.sincronizarEstadoCaja
      .mockResolvedValueOnce({
        success: true,
        stateKnown: true,
        cashSession: fixtures.hookState.cajaActual,
        financialStatus: 'OPEN'
      })
      .mockResolvedValueOnce({ success: false, stateKnown: false, networkUnavailable: true })
      .mockImplementation(async () => ({
        success: true,
        stateKnown: true,
        cashSession: fixtures.hookState.cajaActual,
        financialStatus: 'OPEN'
      }));
    const view = renderCajaPage();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir entrada' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    fireEvent.submit(screen.getByRole('form', { name: 'Formulario de entrada' }));
    await waitFor(() => expect(fixtures.getCashIntentDiagnostic).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getAllByRole('button', { name: 'Actualizar diagnóstico financiero' })[0]);

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Caja no pudo verificar el saldo actualizado'));
    expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeDisabled();
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar verificación de Caja' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeEnabled());
    expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument();
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(1);
    expect(fixtures.hookState.sincronizarEstadoCaja).toHaveBeenCalledTimes(3);
    expect(fixtures.hookState.sincronizarEstadoCaja).toHaveBeenNthCalledWith(1, { force: true });
    expect(screen.getByRole('status')).toHaveTextContent('La recuperación financiera quedó confirmada');

    fixtures.actorRuntime = {
      ...fixtures.actorRuntime,
      generation: fixtures.actorRuntime.generation + 1,
      sessionId: 'staff-session-recovered'
    };
    view.rerender(cajaPageTree());
    await act(async () => fixtures.actorListeners.forEach((listener) => listener()));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeEnabled());
    expect(screen.queryByText('La recuperación financiera quedó confirmada')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Abrir salida' }));
    expect(screen.getByRole('dialog', { name: 'Registrar salida' })).toBeVisible();
    expect(screen.queryByText('La recuperación financiera quedó confirmada')).not.toBeInTheDocument();
    fireEvent.submit(screen.getByRole('form', { name: 'Formulario de salida' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Registrar salida' })).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Abrir ajuste' }));
    expect(screen.getByRole('dialog', { name: 'Ajuste de caja' })).toBeVisible();
    expect(screen.queryByText('La recuperación financiera quedó confirmada')).not.toBeInTheDocument();
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(2);
  });

  it('resolves a missing intent id through its idempotency key without repeating the movement', async () => {
    fixtures.hookState = makeHookState({ actorKey: 'staff:recovery-actor', isStaff: true });
    const pending = cashDiagnostic({ intentId: 'financial:v1:key-recovered-entry' });
    const reconciled = { ...pending, financialStatus: 'COMPLETED', projectionStatus: 'APPLIED' };
    fixtures.getCashIntentByIdempotencyKey.mockImplementation(async ({ idempotencyKey }) => (
      cashIntent(pending, idempotencyKey)
    ));
    fixtures.getCashIntentDiagnostic
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(reconciled);
    fixtures.hookState.registrarMovimiento.mockResolvedValue({
      success: false,
      isFinancialOperationAmbiguous: true,
      financialStatus: 'PENDING_RECEIPT'
    });
    renderCajaPage();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir entrada' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    fireEvent.submit(screen.getByRole('form', { name: 'Formulario de entrada' }));
    await waitFor(() => expect(fixtures.getCashIntentByIdempotencyKey).toHaveBeenCalledTimes(1));
    const idempotencyKey = fixtures.getCashIntentByIdempotencyKey.mock.calls[0][0].idempotencyKey;
    expect(idempotencyKey).toBe(fixtures.hookState.registrarMovimiento.mock.calls[0][3].idempotencyKey);
    expect(screen.getByRole('button', { name: 'Guardar entrada' })).toBeDisabled();
    fireEvent.click(screen.getAllByRole('button', { name: 'Actualizar diagnóstico financiero' })[0]);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir entrada' })).toBeEnabled());
    expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument();
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(1);
    expect(fixtures.hookState.sincronizarEstadoCaja).toHaveBeenCalledWith({ force: true });
  });

  it('keeps an unidentified ambiguous operation blocked with an explicit diagnostic review path', async () => {
    fixtures.hookState.registrarMovimiento.mockResolvedValue({
      success: false,
      isFinancialOperationAmbiguous: true,
      financialStatus: 'PENDING_RECEIPT'
    });
    renderCajaPage();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir entrada' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    const form = screen.getByRole('form', { name: 'Formulario de entrada' });
    fireEvent.submit(form);

    expect(await screen.findByRole('alert')).toHaveTextContent('todavía no pudo vincular esta operación');
    expect(screen.getByRole('button', { name: 'Guardar entrada' })).toBeDisabled();
    fireEvent.submit(form);
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Revisar diagnóstico financiero' }));
    expect(screen.getByRole('button', { name: 'Revisar diagnóstico financiero' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Reintentar verificación segura' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeDisabled();
  });

  it('isolates a pending lock across actor, cash session, and business changes', async () => {
    const oldSessionId = fixtures.hookState.cajaActual.id;
    const oldIntent = cashDiagnostic({ intentId: 'financial:v1:isolated-entry' });
    fixtures.listCashIntents.mockResolvedValueOnce([]);
    fixtures.listCashIntents.mockImplementation(async ({ actorHandle }) => (
      actorHandle.tenant.opaqueId === 'tenant-a' && actorHandle.actorKey === 'admin:stable-admin'
        ? [oldIntent]
        : []
    ));
    fixtures.getCashIntentDiagnostic.mockResolvedValue(oldIntent);
    fixtures.hookState.registrarMovimiento.mockResolvedValue({
      success: false,
      isFinancialOperationAmbiguous: true,
      financialStatus: 'PENDING_RECEIPT',
      financialIntentId: oldIntent.intentId
    });
    const originalRegistrar = fixtures.hookState.registrarMovimiento;
    const view = renderCajaPage();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir entrada' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    fireEvent.submit(screen.getByRole('form', { name: 'Formulario de entrada' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeDisabled());

    fixtures.actorRuntime = {
      ...fixtures.actorRuntime,
      generation: fixtures.actorRuntime.generation + 1,
      sessionId: 'admin-session-renewed'
    };
    fixtures.hookState = makeHookState({
      actorKey: 'admin:stable-admin',
      cajaActual: { id: oldSessionId, actor_key: 'admin:stable-admin', estado: 'abierta' }
    });
    view.rerender(cajaPageTree());
    await act(async () => fixtures.actorListeners.forEach((listener) => listener()));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeDisabled());

    fixtures.hookState = makeHookState({
      actorKey: 'staff:other-actor',
      isStaff: true,
      cajaActual: { id: oldSessionId, actor_key: 'staff:other-actor', estado: 'abierta' }
    });
    view.rerender(cajaPageTree());
    await act(async () => fixtures.actorListeners.forEach((listener) => listener()));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeEnabled());

    fixtures.hookState = makeHookState({
      actorKey: 'staff:other-actor',
      isStaff: true,
      cajaActual: { id: 'cash-session-b', actor_key: 'staff:other-actor', estado: 'abierta' }
    });
    view.rerender(cajaPageTree());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeEnabled());

    fixtures.actorRuntime = {
      ...fixtures.actorRuntime,
      generation: fixtures.actorRuntime.generation + 1,
      actorType: 'admin',
      actorId: 'stable-admin',
      actorKey: 'admin:stable-admin',
      tenant: { opaqueId: 'tenant-b', databaseName: 'db-b', generation: 2 },
      sessionId: 'admin-session-b'
    };
    fixtures.hookState = makeHookState({
      actorKey: 'admin:stable-admin',
      cajaActual: { id: oldSessionId, actor_key: 'admin:stable-admin', estado: 'abierta' }
    });
    view.rerender(cajaPageTree());
    await act(async () => fixtures.actorListeners.forEach((listener) => listener()));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeEnabled());
    expect(originalRegistrar).toHaveBeenCalledTimes(1);
  });

  it('ignores a late response from the prior cash session while the new session remains locked', async () => {
    const priorResponse = deferred();
    const priorIntent = cashDiagnostic({ intentId: 'financial:v1:prior-session-entry' });
    const nextIntent = cashDiagnostic({
      intentId: 'financial:v1:next-session-entry',
      cashSessionId: 'cash-session-b'
    });
    const priorCashSync = fixtures.hookState.sincronizarEstadoCaja;
    const priorRegistrar = fixtures.hookState.registrarMovimiento;
    fixtures.listCashIntents.mockImplementation(async () => (
      fixtures.hookState.cajaActual?.id === 'cash-session-b' ? [nextIntent] : []
    ));
    fixtures.getCashIntentDiagnostic.mockReturnValue(priorResponse.promise);
    fixtures.hookState.registrarMovimiento.mockResolvedValue({
      success: false,
      isFinancialOperationAmbiguous: true,
      financialStatus: 'PENDING_RECEIPT',
      financialIntentId: priorIntent.intentId
    });
    const view = renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    fireEvent.submit(screen.getByRole('form', { name: 'Formulario de entrada' }));
    await waitFor(() => expect(fixtures.getCashIntentDiagnostic).toHaveBeenCalledTimes(1));

    fixtures.hookState = makeHookState({
      actorKey: 'admin:stable-admin',
      cajaActual: { id: 'cash-session-b', actor_key: 'admin:stable-admin', estado: 'abierta' }
    });
    const nextCashSync = fixtures.hookState.sincronizarEstadoCaja;
    view.rerender(cajaPageTree());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeDisabled());
    expect(fixtures.listCashIntents).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Movimiento pendiente de verificación'));
    expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument();
    const nextSessionLockMessage = screen.getByRole('alert').textContent;

    await act(async () => priorResponse.resolve({
      ...priorIntent,
      financialStatus: 'COMPLETED',
      projectionStatus: 'APPLIED'
    }));
    expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(nextSessionLockMessage);
    expect(priorCashSync).toHaveBeenCalledTimes(1);
    expect(nextCashSync).not.toHaveBeenCalled();
    expect(priorRegistrar).toHaveBeenCalledTimes(1);
    expect(fixtures.hookState.registrarMovimiento).not.toHaveBeenCalled();
  });

  it('keeps Free Local cash operations independent of FIN01 Cloud', async () => {
    fixtures.hookState = makeHookState({ isCloudCash: false });
    renderCajaPage();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir entrada' })).toBeEnabled());
    expect(fixtures.listCashIntents).not.toHaveBeenCalled();
    expect(fixtures.getCashIntentDiagnostic).not.toHaveBeenCalled();
    expect(fixtures.getCashIntentByIdempotencyKey).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    fireEvent.submit(screen.getByRole('form', { name: 'Formulario de entrada' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument());
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(1);
    expect(fixtures.listCashIntents).not.toHaveBeenCalled();
    expect(fixtures.getCashIntentDiagnostic).not.toHaveBeenCalled();
    expect(fixtures.getCashIntentByIdempotencyKey).not.toHaveBeenCalled();
  });

  it('consumes a confirmed exit form after its Caja refresh succeeds', async () => {
    fixtures.hookState.registrarMovimiento.mockResolvedValueOnce({ success: true, refreshPending: true });
    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Abrir salida' }));
    fireEvent.submit(screen.getByRole('form', { name: 'Formulario de salida' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('verificar el saldo actualizado');
    expect(screen.getByRole('button', { name: 'Registrar salida' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar verificación de Caja' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Registrar salida' })).not.toBeInTheDocument());
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Abrir salida' }));
    fireEvent.submit(screen.getByRole('form', { name: 'Formulario de salida' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Registrar salida' })).not.toBeInTheDocument());
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(2);
    expect(fixtures.hookState.registrarMovimiento.mock.calls[0][3].idempotencyKey)
      .not.toBe(fixtures.hookState.registrarMovimiento.mock.calls[1][3].idempotencyKey);
  });

  it.each([
    ['entrada', 'salida'],
    ['salida', 'entrada']
  ])('keeps consecutive %s then %s messages attached to their own operation', async (firstOperation, secondOperation) => {
    fixtures.hookState.registrarMovimiento
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: true });
    renderCajaPage();
    await waitForCashPageReady();

    const openForm = (operation) => fireEvent.click(screen.getByRole('button', {
      name: operation === 'entrada' ? 'Abrir entrada' : 'Abrir salida'
    }));
    const submitForm = (operation) => fireEvent.submit(screen.getByRole('form', {
      name: operation === 'entrada' ? 'Formulario de entrada' : 'Formulario de salida'
    }));
    const successMessage = (operation) => operation === 'entrada'
      ? 'Entrada registrada correctamente.'
      : 'Salida registrada correctamente.';

    openForm(firstOperation);
    submitForm(firstOperation);
    await waitFor(() => expect(fixtures.showMessage).toHaveBeenNthCalledWith(
      1, successMessage(firstOperation), null, { type: 'success' }
    ));
    await waitFor(() => expect(screen.queryByRole('dialog', {
      name: firstOperation === 'entrada' ? 'Registrar entrada' : 'Registrar salida'
    })).not.toBeInTheDocument());

    openForm(secondOperation);
    submitForm(secondOperation);
    await waitFor(() => expect(fixtures.showMessage).toHaveBeenNthCalledWith(
      2, successMessage(secondOperation), null, { type: 'success' }
    ));
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenNthCalledWith(
      1, firstOperation, '25', firstOperation === 'entrada' ? 'Cambio' : 'Gasto',
      { idempotencyKey: expect.any(String) }
    );
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenNthCalledWith(
      2, secondOperation, '25', secondOperation === 'entrada' ? 'Cambio' : 'Gasto',
      { idempotencyKey: expect.any(String) }
    );
  });

  it('does not let more than 100 irrelevant other-session rows hide continuity', async () => {
    fixtures.listCashIntents.mockResolvedValueOnce(Array.from({ length: 100 }, (_, index) => cashDiagnostic({
      intentId: `financial:v1:other-session-${index}`,
      cashSessionId: 'another-cash-session'
    })));
    renderCajaPage();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeEnabled());
    expect(fixtures.hookState.sincronizarEstadoCaja).toHaveBeenCalledWith({ force: true });
  });

  it('recovers a failed projection after reconciliation without repeating an adjustment', async () => {
    fixtures.hookState = makeHookState({ actorKey: 'staff:recovery-actor', isStaff: true });
    const projectionFailed = cashDiagnostic({
      intentId: 'financial:v1:projection-recovery-adjustment',
      financialStatus: 'COMPLETED',
      projectionStatus: 'FAILED'
    });
    const projectionApplied = { ...projectionFailed, projectionStatus: 'APPLIED' };
    fixtures.getCashIntentDiagnostic
      .mockResolvedValueOnce(projectionFailed)
      .mockResolvedValueOnce(projectionApplied);
    fixtures.hookState.registrarAjusteCaja.mockResolvedValue({
      success: true,
      syncPending: true,
      financialStatus: 'COMPLETED',
      projectionStatus: 'FAILED',
      financialIntentId: projectionFailed.intentId,
      tipo: 'ajuste_entrada',
      monto_ajuste: '25',
      noChange: false
    });
    renderCajaPage();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Abrir ajuste' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Abrir ajuste' }));
    fireEvent.click(screen.getByRole('button', { name: 'Enviar ajuste' }));
    await waitFor(() => expect(fixtures.getCashIntentDiagnostic).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('alert')).toHaveTextContent('El movimiento se confirmó');
    fireEvent.click(screen.getAllByRole('button', { name: 'Actualizar diagnóstico financiero' })[0]);

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Ajuste de caja' })).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Abrir ajuste' })).toBeEnabled();
    expect(fixtures.hookState.registrarAjusteCaja).toHaveBeenCalledTimes(1);
    expect(fixtures.hookState.sincronizarEstadoCaja).toHaveBeenCalledWith({ force: true });
  });

  it('keeps a confirmed adjustment locked when its local projection needs recovery', async () => {
    fixtures.hookState.registrarAjusteCaja.mockResolvedValue({
      success: true,
      noChange: false,
      tipo: 'ajuste_entrada',
      monto_ajuste: '25',
      syncPending: true,
      financialStatus: 'COMPLETED',
      projectionStatus: 'FAILED',
      response: { financialIntentId: 'financial:v1:confirmed-adjustment' }
    });
    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Abrir ajuste' }));

    const submit = screen.getByRole('button', { name: 'Enviar ajuste' });
    fireEvent.click(submit);

    expect(await screen.findByRole('alert')).toHaveTextContent('El movimiento se confirmó');
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument();
    expect(fixtures.hookState.registrarAjusteCaja).toHaveBeenCalledTimes(1);
  });

  it('keeps a confirmed movement protected until a later Caja refresh succeeds', async () => {
    fixtures.hookState.registrarMovimiento
      .mockResolvedValueOnce({ success: true, refreshPending: true })
      .mockResolvedValueOnce({ success: true });
    fixtures.hookState.sincronizarEstadoCaja
      .mockResolvedValueOnce({
        success: true,
        stateKnown: true,
        cashSession: fixtures.hookState.cajaActual,
        financialStatus: 'OPEN'
      })
      .mockResolvedValueOnce({ success: false, stateKnown: false, networkUnavailable: true })
      .mockImplementation(async () => ({
        success: true,
        stateKnown: true,
        cashSession: fixtures.hookState.cajaActual,
        financialStatus: 'OPEN'
      }));
    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar entrada' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('verificar el saldo actualizado');
    expect(screen.getByRole('button', { name: 'Guardar entrada' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar verificación de Caja' }));
    await waitFor(() => expect(fixtures.hookState.sincronizarEstadoCaja).toHaveBeenCalledWith({ force: true }));
    expect(screen.getByRole('button', { name: 'Abrir salida' })).toBeDisabled();
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Reintentar verificación de Caja' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar entrada' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument());
    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(2);
    expect(fixtures.hookState.registrarMovimiento.mock.calls[0][3].idempotencyKey)
      .not.toBe(fixtures.hookState.registrarMovimiento.mock.calls[1][3].idempotencyKey);
  });

  it('allows two independent movements with the same amount and concept using distinct keys', async () => {
    fixtures.hookState.registrarMovimiento.mockResolvedValue({ success: true });
    renderCajaPage();
    await waitForCashPageReady();

    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar entrada' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar entrada' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument());

    expect(fixtures.hookState.registrarMovimiento).toHaveBeenCalledTimes(2);
    expect(fixtures.hookState.registrarMovimiento.mock.calls.map(([type, amount, concept]) => [type, amount, concept]))
      .toEqual([['entrada', '25', 'Cambio'], ['entrada', '25', 'Cambio']]);
    expect(fixtures.hookState.registrarMovimiento.mock.calls[0][3].idempotencyKey)
      .not.toBe(fixtures.hookState.registrarMovimiento.mock.calls[1][3].idempotencyKey);
  });

  it('muestra un solo aviso de conexión accesible en vez de duplicar el encabezado técnico', () => {
    fixtures.hookState = {
      ...makeHookState({ estadoCaja: 'financial_blocked', cajaActual: null }),
      networkUnavailable: true
    };
    renderCajaPage();

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('No se puede verificar Caja');
    expect(alert).toHaveTextContent('modo de solo consulta');
    expect(alert).not.toHaveTextContent(/Supabase/i);
    expect(screen.getByRole('button', { name: 'Reintentar verificación' })).toBeVisible();
    expect(document.querySelectorAll('.caja-network-recovery')).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1, name: 'Caja' })).toBeVisible();
    expect(screen.getByText('Solo consulta')).toBeVisible();
  });

  it('compares the stable actor key across both cash session field aliases', () => {
    expect(isCashSessionOwnedByActor({ actor_key: 'admin:a' }, { actorKey: 'admin:a' })).toBe(true);
    expect(isCashSessionOwnedByActor({ actorKey: 'staff:b' }, { actorKey: 'staff:b' })).toBe(true);
    expect(isCashSessionOwnedByActor({ actor_key: 'admin:a' }, { actorKey: 'admin:b' })).toBe(false);
    expect(isCashSessionOwnedByActor({ responsible_name: 'Administradora A' }, { actorKey: 'admin:a' })).toBe(false);
  });

  it('routes a cloud Admin closing their own stable session to the normal owner Corte', async () => {
    fixtures.hookState = makeHookState({
      actorKey: 'admin:stable-admin',
      cajaActual: { id: 'cash-admin-own', actor_key: 'admin:stable-admin', estado: 'abierta', monto_inicial: '100' }
    });

    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));

    expect(screen.getByRole('dialog', { name: 'Corte de caja del propietario' })).toBeVisible();
    expect(screen.queryByRole('dialog', { name: 'Auditoría administrativa' })).not.toBeInTheDocument();
    expect(fixtures.closeAdmin).not.toHaveBeenCalled();
  });

  it('shows the confirmed result, opens its receipt without repeating the close, and refreshes grouped attention', async () => {
    fixtures.hookState = makeHookState({
      actorKey: 'admin:stable-admin',
      isCloudCash: false,
      cajaActual: { id: 'cash-local-own', actor_key: 'admin:stable-admin', estado: 'abierta', monto_inicial: '100' }
    });
    const dispatchSpy = vi.spyOn(window, 'dispatchEvent');
    const print = vi.spyOn(window, 'print').mockImplementation(() => {
      window.dispatchEvent(new Event('afterprint'));
    });

    renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));

    expect(await screen.findByRole('dialog', { name: 'Corte confirmado' })).toBeVisible();
    expect(screen.getByRole('heading', { level: 3, name: 'Corte confirmado' })).toBeVisible();
    expect(screen.getByText('Caja Local · Mostrador 1')).toBeVisible();
    expect(screen.getByRole('region', { name: 'Comprobante' })).toBeVisible();
    expect(screen.getByRole('region', { name: 'Respaldo' })).toHaveTextContent('Confirmado');
    expect(screen.getByRole('region', { name: 'Respaldo' })).toHaveTextContent('No configurado');
    fireEvent.click(screen.getByRole('button', { name: 'Ver comprobante' }));
    expect(screen.getByRole('dialog', { name: 'Comprobante de corte' })).toBeVisible();
    expect(screen.getByText('Efectivo esperado').parentElement).toHaveTextContent('$140.00');
    fireEvent.click(screen.getByRole('button', { name: 'Imprimir / guardar PDF' }));
    expect(print).toHaveBeenCalledTimes(1);
    expect(document.body).not.toHaveClass('cash-close-receipt-printing');
    fireEvent.click(screen.getByRole('button', { name: 'Volver al resultado' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar comprobante' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(fixtures.ownerClose).toHaveBeenCalledWith('100', '0', '');
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
    expect(dispatchSpy.mock.calls.some(([event]) => event.type === 'lanzo:cash-sync-updated')).toBe(true);
  });

  it('keeps confirmed close A available when its reactive sync changes Caja to needs_opening and null', async () => {
    const closeResponse = deferred();
    fixtures.hookState = makeHookState({
      isCloudCash: false,
      cajaActual: { id: 'cash-session-a', actor_key: 'admin:stable-admin', estado: 'abierta', monto_inicial: '100' }
    });
    fixtures.ownerClose.mockReturnValue(closeResponse.promise);
    const view = renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);

    // This is the reactive state published by the post-close sync before the close promise resolves.
    fixtures.hookState = makeHookState({ isCloudCash: false, cajaActual: null, estadoCaja: 'needs_opening' });
    view.rerender(cajaPageTree());
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Corte de caja del propietario' })).not.toBeInTheDocument());

    await act(async () => closeResponse.resolve({
      success: true,
      cashSessionId: 'cash-session-a',
      cashSession: { id: 'cash-session-a', status: 'closed' },
      summary: { cashSessionId: 'cash-session-a', contado: '100', teorico: '100', diferencia: '0' }
    }));

    expect(await screen.findByRole('dialog', { name: 'Corte confirmado' })).toBeVisible();
    expect(screen.getByRole('region', { name: 'Comprobante' })).toBeVisible();
    expect(await screen.findByRole('region', { name: 'Respaldo' })).toHaveTextContent('Confirmado');
    expect(backupManager.backup).toHaveBeenCalledTimes(1);
    expect(backupManager.backup).toHaveBeenCalledWith({ reason: 'cash_close', manual: true, includeBlob: false });
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
  });

  it('does not publish a confirmed owner close over a different active cash session', async () => {
    const closeResponse = deferred();
    fixtures.hookState = makeHookState({
      isCloudCash: false,
      cajaActual: { id: 'cash-session-a', actor_key: 'admin:stable-admin', estado: 'abierta' }
    });
    fixtures.ownerClose.mockReturnValue(closeResponse.promise);
    const view = renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);

    fixtures.hookState = makeHookState({
      isCloudCash: false,
      cajaActual: { id: 'cash-session-b', actor_key: 'admin:stable-admin', estado: 'abierta' }
    });
    view.rerender(cajaPageTree());
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Corte de caja del propietario' })).not.toBeInTheDocument());

    await act(async () => closeResponse.resolve({
      success: true,
      cashSessionId: 'cash-session-a',
      summary: { cashSessionId: 'cash-session-a', contado: '100', teorico: '100', diferencia: '0' }
    }));

    expect(screen.queryByRole('dialog', { name: 'Corte confirmado' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ver resultado' })).not.toBeInTheDocument();
    expect(backupManager.backup).not.toHaveBeenCalled();
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
  });

  it('does not publish an owner close after actor generation changes with the same session id', async () => {
    const closeResponse = deferred();
    fixtures.hookState = makeHookState({
      isCloudCash: false,
      cajaActual: { id: 'cash-session-same', actor_key: 'admin:stable-admin', estado: 'abierta' }
    });
    fixtures.ownerClose.mockReturnValue(closeResponse.promise);
    const view = renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));

    fixtures.actorRuntime = { ...fixtures.actorRuntime, generation: fixtures.actorRuntime.generation + 1, sessionId: 'admin-session-b' };
    view.rerender(cajaPageTree());
    await act(async () => fixtures.actorListeners.forEach((listener) => listener()));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Corte de caja del propietario' })).not.toBeInTheDocument());

    await act(async () => closeResponse.resolve({
      success: true,
      cashSessionId: 'cash-session-same',
      summary: { cashSessionId: 'cash-session-same', contado: '100', teorico: '100', diferencia: '0' }
    }));

    expect(screen.queryByRole('dialog', { name: 'Corte confirmado' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ver resultado' })).not.toBeInTheDocument();
    expect(backupManager.backup).not.toHaveBeenCalled();
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
  });

  it('does not publish an administrative close result after its context changes', async () => {
    const closeResponse = deferred();
    fixtures.closeAdmin.mockReturnValue(closeResponse.promise);
    fixtures.hookState = makeHookState({
      actorKey: 'admin:stable-admin',
      cajaActual: null,
      estadoCaja: 'financial_handoff_required',
      aperturaPendiente: { stationOpenCashSession: { id: 'cash-foreign-staff', actor_key: 'staff:stable-staff' } }
    });
    const view = renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Revisar caja ajena' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre administrativo' }));
    expect(fixtures.closeAdmin).toHaveBeenCalledTimes(1);

    fixtures.actorRuntime = { ...fixtures.actorRuntime, generation: fixtures.actorRuntime.generation + 1, sessionId: 'admin-session-b' };
    fixtures.hookState = makeHookState({
      actorKey: 'admin:stable-admin',
      cajaActual: null,
      estadoCaja: 'financial_handoff_required',
      aperturaPendiente: { stationOpenCashSession: { id: 'cash-foreign-staff', actor_key: 'staff:stable-staff' } }
    });
    view.rerender(cajaPageTree());
    await act(async () => fixtures.actorListeners.forEach((listener) => listener()));

    await act(async () => closeResponse.resolve({
      success: true,
      cashSession: { id: 'cash-foreign-staff', status: 'closed' }
    }));

    expect(screen.queryByRole('dialog', { name: 'Corte confirmado' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ver resultado' })).not.toBeInTheDocument();
    expect(backupManager.backup).not.toHaveBeenCalled();
    expect(fixtures.closeAdmin).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('keeps a confirmed cash close successful when the Drive upload fails', async () => {
    fixtures.driveSession = {
      accessToken: 'temporary-drive-token',
      expiresAt: Date.now() + 60_000,
      connected: true
    };
    backupManager.backup.mockResolvedValue({
      success: true,
      blob: new Blob(['encrypted backup']),
      fileName: 'RESPALDO_LANZO_test.lzbk'
    });
    uploadBackup.mockRejectedValue(Object.assign(new Error('Drive unavailable'), { code: 'NETWORK_ERROR' }));

    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));

    expect(await screen.findByRole('dialog', { name: 'Corte confirmado' })).toBeVisible();
    await waitFor(() => expect(uploadBackup).toHaveBeenCalledTimes(1));
    expect(backupManager.backup).toHaveBeenCalledWith({ reason: 'cash_close', manual: true, includeBlob: true });
    expect(screen.getByRole('region', { name: 'Resultado financiero' })).toHaveTextContent('Corte confirmado');
    expect(screen.getByRole('region', { name: 'Respaldo' })).toHaveTextContent('Copia localConfirmado');
    expect(screen.getByRole('region', { name: 'Respaldo' })).toHaveTextContent('Google DriveFallido');
    expect(screen.getByRole('region', { name: 'Respaldo' })).toHaveTextContent('no se confirmó la subida a Google Drive');
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
  });

  it('shows pending post-close synchronization separately and retries only the refresh', async () => {
    fixtures.hookState = makeHookState({ isCloudCash: false });
    fixtures.ownerClose.mockResolvedValue({
      success: true,
      syncPending: true,
      cashSessionId: fixtures.currentCashSessionId,
      summary: {
        cashSessionId: fixtures.currentCashSessionId,
        responsable: 'Administradora A',
        estacion: 'Mostrador 1',
        teorico: '140',
        contado: '140',
        diferencia: '0'
      }
    });
    renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));

    expect(await screen.findByRole('region', { name: 'Sincronización' })).toHaveTextContent('Pendiente de actualización');
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar estado de Caja' }));
    await waitFor(() => expect(screen.getByRole('region', { name: 'Sincronización' })).toHaveTextContent('Actualización confirmada'));
    expect(fixtures.hookState.sincronizarEstadoCaja).toHaveBeenCalledTimes(1);
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the financial close confirmed and provides the supported recovery action for a locked backup', async () => {
    backupManager.backup.mockRejectedValue(Object.assign(new Error('BACKUP_SESSION_LOCKED'), {
      code: 'BACKUP_SESSION_LOCKED'
    }));

    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));

    expect(await screen.findByRole('dialog', { name: 'Corte confirmado' })).toBeVisible();
    const recover = await screen.findByRole('button', { name: 'Desbloquear respaldo' });
    expect(screen.getByRole('region', { name: 'Resultado financiero' })).toHaveTextContent('Corte confirmado');
    fireEvent.click(recover);
    expect(screen.getByText('Respaldos de configuración')).toBeVisible();
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
  });

  it('confirms the first Local cut without requesting a PIN that does not exist, and opens setup without closing again', async () => {
    fixtures.hookState = makeHookState({ isCloudCash: false });
    backupManager.backup.mockRejectedValue(new Error('BACKUP_NOT_CONFIGURED'));
    renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));
    expect(await screen.findByRole('button', { name: 'Configurar respaldo' })).toBeVisible();
    expect(screen.getByRole('region', { name: 'Respaldo' })).toHaveTextContent('No se creó el respaldo porque todavía no has configurado el PIN.');
    fireEvent.click(screen.getByRole('button', { name: 'Configurar respaldo' }));
    expect(screen.getByText('Respaldos de configuración')).toBeVisible();
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
    expect(backupManager.backup).toHaveBeenCalledTimes(1);
    expect(uploadBackup).not.toHaveBeenCalled();
  });

  it('offers unlocking only for a configured locked backup and routes to settings without repeating the cut', async () => {
    fixtures.hookState = makeHookState({ isCloudCash: false });
    backupManager.backup.mockRejectedValue(new Error('BACKUP_SESSION_LOCKED'));
    renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));
    expect(await screen.findByRole('button', { name: 'Desbloquear respaldo' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Desbloquear respaldo' }));
    expect(screen.getByText('Respaldos de configuración')).toBeVisible();
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
  });

  it('does not expose a backup-settings action to an actor without backup access', async () => {
    fixtures.canAccessBackup = false;
    backupManager.backup.mockRejectedValue(new Error('BACKUP_NOT_CONFIGURED'));
    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));
    expect(await screen.findByRole('region', { name: 'Respaldo' })).toHaveTextContent('Pide a una persona con permiso de respaldos');
    expect(screen.queryByRole('button', { name: 'Configurar respaldo' })).not.toBeInTheDocument();
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
  });

  it.each([{ success: false }, { success: true, skipped: true }, { success: true }])('does not claim creation without a confirmed file (%j)', async (result) => {
    backupManager.backup.mockResolvedValue(result);
    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));
    expect(await screen.findByRole('region', { name: 'Respaldo' })).toHaveTextContent('No se confirmó la creación de un archivo de respaldo.');
    expect(screen.getByRole('region', { name: 'Resultado financiero' })).toHaveTextContent('Corte confirmado');
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
    expect(uploadBackup).not.toHaveBeenCalled();
  });

  it('keeps a pending backup separate and lets the operator close the result without repeating the cut', async () => {
    let finishBackup;
    backupManager.backup.mockReturnValue(new Promise(resolve => { finishBackup = resolve; }));
    fixtures.hookState = makeHookState({ isCloudCash: false });
    renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));
    expect(await screen.findByRole('dialog', { name: 'Corte confirmado' })).toBeVisible();
    await waitFor(() => expect(backupManager.backup).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('region', { name: 'Respaldo' })).toHaveTextContent('Copia localPendiente');
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar comprobante' }));
    expect(document.querySelector('.cash-close-receipt-dialog-backdrop')).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Ver resultado' })).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Abrir entrada' }));
    expect(screen.getByRole('dialog', { name: 'Registrar entrada' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar entrada' }));
    expect(screen.queryByRole('dialog', { name: 'Registrar entrada' })).not.toBeInTheDocument();

    await act(async () => finishBackup({ success: false }));
    expect(document.querySelector('.cash-close-receipt-dialog-backdrop')).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Ver resultado' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Ver resultado' }));
    expect(screen.getByRole('dialog', { name: 'Corte confirmado' })).toBeVisible();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.querySelector('.cash-close-receipt-dialog-backdrop')).not.toBeInTheDocument();
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Ver resultado' })).toBeVisible();
    expect(screen.queryByText('Reintentar corte')).not.toBeInTheDocument();
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
  });

  it('invalidates a minimized close result when the active cash session changes', async () => {
    let finishBackup;
    backupManager.backup.mockReturnValue(new Promise(resolve => { finishBackup = resolve; }));
    fixtures.hookState = makeHookState({
      isCloudCash: false,
      cajaActual: { id: 'cash-session-before-reopen', actor_key: 'admin:stable-admin', estado: 'abierta' }
    });
    const view = renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));
    expect(await screen.findByRole('dialog', { name: 'Corte confirmado' })).toBeVisible();
    await waitFor(() => expect(backupManager.backup).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar comprobante' }));
    expect(await screen.findByRole('button', { name: 'Ver resultado' })).toBeVisible();

    fixtures.hookState = makeHookState({
      isCloudCash: false,
      cajaActual: { id: 'cash-session-after-reopen', actor_key: 'admin:stable-admin', estado: 'abierta' }
    });
    view.rerender(cajaPageTree());
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Ver resultado' })).not.toBeInTheDocument());
    await act(async () => finishBackup({ success: false }));

    expect(document.querySelector('.cash-close-receipt-dialog-backdrop')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ver resultado' })).not.toBeInTheDocument();
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the confirmed close result available after its backup finishes late', async () => {
    let finishBackup;
    backupManager.backup.mockReturnValue(new Promise(resolve => { finishBackup = resolve; }));
    fixtures.hookState = makeHookState({ isCloudCash: false });
    renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));
    expect(await screen.findByRole('dialog', { name: 'Corte confirmado' })).toBeVisible();
    await waitFor(() => expect(backupManager.backup).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar comprobante' }));
    expect(await screen.findByRole('button', { name: 'Ver resultado' })).toBeVisible();

    await act(async () => finishBackup({ success: true, fileName: 'cash-close.lzbk' }));
    expect(document.querySelector('.cash-close-receipt-dialog-backdrop')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ver resultado' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Ver resultado' }));
    expect(screen.getByRole('dialog', { name: 'Corte confirmado' })).toBeVisible();
    expect(screen.getByRole('region', { name: 'Resultado financiero' })).toHaveTextContent('Corte confirmado');
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
  });

  it('reports partial backup coverage while preserving the completed cash close', async () => {
    backupManager.backup.mockResolvedValue({ success: true, fileName: 'partial.lzbk', warnings: ['PARTIAL_COVERAGE'] });

    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));

    expect(await screen.findByRole('region', { name: 'Respaldo' })).toHaveTextContent('cobertura parcial');
    expect(screen.getByRole('region', { name: 'Resultado financiero' })).toHaveTextContent('Corte confirmado');
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
  });

  it('maps backup permission failures to the supported recovery path', () => {
    expect(getCashCloseBackupFailureMessage({ code: 'BACKUP_PERMISSION_REQUIRED' }))
      .toContain('Concede de nuevo el permiso de la carpeta local en Ajustes > Respaldos');
  });

  it('reports Drive upload success separately when cleanup remains pending after cash close', async () => {
    fixtures.driveSession = {
      accessToken: 'temporary-drive-token',
      expiresAt: Date.now() + 60_000,
      connected: true
    };
    backupManager.backup.mockResolvedValue({
      success: true,
      blob: new Blob(['encrypted backup']),
      fileName: 'RESPALDO_LANZO_test.lzbk'
    });
    uploadBackup.mockResolvedValue({ uploadStatus: 'confirmed', cleanupStatus: 'pending' });

    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));

    expect(await screen.findByRole('region', { name: 'Respaldo' })).toHaveTextContent('Google DriveConfirmado');
    expect(screen.getByRole('region', { name: 'Respaldo' })).toHaveTextContent('limpieza de copias anteriores está pendiente');
    expect(screen.getByRole('region', { name: 'Resultado financiero' })).toHaveTextContent('Corte confirmado');
  });

  it('keeps the cash close confirmed and warns when Drive transfer state is uncertain', async () => {
    fixtures.driveSession = {
      accessToken: 'temporary-drive-token',
      expiresAt: Date.now() + 60_000,
      connected: true
    };
    backupManager.backup.mockResolvedValue({
      success: true,
      blob: new Blob(['encrypted backup']),
      fileName: 'RESPALDO_LANZO_test.lzbk'
    });
    uploadBackup.mockResolvedValue({
      uploadStatus: 'verification_pending',
      transferStatus: 'pending',
      verificationStatus: 'pending',
      uploadedFile: null
    });

    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));

    expect(await screen.findByRole('region', { name: 'Respaldo' })).toHaveTextContent('No se pudo determinar si Google Drive terminó la transferencia');
    expect(screen.getByRole('region', { name: 'Respaldo' })).toHaveTextContent('Google DrivePendiente de verificación');
    expect(screen.getByRole('region', { name: 'Resultado financiero' })).toHaveTextContent('Corte confirmado');
    expect(fixtures.closeAdmin).not.toHaveBeenCalled();
  });

  it('routes Staff closing their own stable session to the normal owner Corte', async () => {
    fixtures.hookState = makeHookState({
      actorKey: 'staff:stable-staff',
      isStaff: true,
      cajaActual: { id: 'cash-staff-own', actorKey: 'staff:stable-staff', estado: 'abierta', monto_inicial: '100' }
    });

    renderCajaPage();
    await waitForCashPageReady();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));

    expect(screen.getByRole('dialog', { name: 'Corte de caja del propietario' })).toBeVisible();
    expect(fixtures.closeAdmin).not.toHaveBeenCalled();
  });

  it('keeps foreign Admin closure on the explicit administrative review surface', async () => {
    fixtures.hookState = makeHookState({
      actorKey: 'admin:stable-admin',
      cajaActual: null,
      estadoCaja: 'financial_handoff_required',
      aperturaPendiente: {
        stationOpenCashSession: {
          id: 'cash-foreign-staff',
          actor_key: 'staff:stable-staff',
          responsible_name: 'Personal B'
        }
      }
    });

    renderCajaPage();
    expect(screen.queryByRole('button', { name: 'Corte de caja' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Revisar caja ajena' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre administrativo' }));

    await waitFor(() => expect(fixtures.closeAdmin).toHaveBeenCalledWith({ cashSessionId: 'cash-foreign-staff' }));
    expect(await screen.findByRole('dialog', { name: 'Corte confirmado' })).toBeVisible();
    expect(screen.getByRole('region', { name: 'Resultado financiero' })).toHaveTextContent('Corte confirmado');
    fireEvent.click(screen.getByRole('button', { name: 'Ver comprobante' }));
    expect(screen.getByRole('dialog', { name: 'Comprobante de corte' })).toHaveTextContent('Este comprobante es parcial');
    expect(fixtures.closeAdmin).toHaveBeenCalledTimes(1);
  });

  it('keeps Staff foreign handoff blocking and de-emphasizes technical identifiers', () => {
    const fullSessionId = 'cash_1234567890abcdefghijklmnopqrstuvwxyz';
    const fullOwnerKey = 'admin:1234567890abcdefghijklmnopqrstuvwxyz';
    fixtures.hookState = makeHookState({
      actorKey: 'staff:stable-staff',
      isStaff: true,
      cajaActual: null,
      estadoCaja: 'financial_handoff_required',
      aperturaPendiente: {
        stationOpenCashSession: {
          id: fullSessionId,
          actor_key: fullOwnerKey,
          responsible_name: 'Administradora Ana'
        }
      }
    });

    renderCajaPage();

    expect(screen.getByRole('alert')).toHaveTextContent('Caja pendiente de cierre');
    expect(screen.getByText('Administradora Ana')).toBeVisible();
    expect(screen.getByText('Estación financiera sin nombre')).toBeVisible();
    expect(screen.getByText('Pendiente de cierre y conteo')).toBeVisible();
    expect(screen.getByText(/debe completar el cierre/i)).toBeVisible();
    expect(screen.queryByText('Ver detalles técnicos')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Corte de caja' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Revisar caja ajena' })).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(fullSessionId);
    expect(document.body.textContent).not.toContain(fullOwnerKey);
    expect(document.body.textContent).not.toContain('Propietario histórico');
    expect(fixtures.closeAdmin).not.toHaveBeenCalled();
  });
});
