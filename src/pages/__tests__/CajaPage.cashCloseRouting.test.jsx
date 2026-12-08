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
  driveSession: { accessToken: null, expiresAt: null, connected: false }
}));

vi.mock('../../hooks/useCaja', () => ({ useCaja: () => fixtures.hookState }));
vi.mock('../../hooks/useModal', () => ({
  useModal: () => ({ isOpen: false, open: vi.fn(), close: vi.fn() })
}));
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
  CashAdjustmentModal: () => null,
  CashEntryModal: () => null,
  CashExitModal: () => null,
  ResumenEstadisticoModal: () => null
}));

vi.mock('../../components/caja/sections', () => ({
  CajaStatusCard: () => null,
  CajaActionsCard: ({ onCorte }) => <button type="button" onClick={onCorte}>Corte de caja</button>,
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
  FinancialDiagnosticsPanel: () => null,
  CajaSectionTabs: () => null
}));

import CajaPage, { getCashCloseBackupFailureMessage, isCashSessionOwnedByActor } from '../CajaPage';
import { backupManager } from '../../services/backup/backupManager';
import { uploadBackup } from '../../services/googleDriveService';

const renderCajaPage = (initialEntry = '/caja') => render(
  <MemoryRouter initialEntries={[initialEntry]}>
    <Routes>
      <Route path="/caja" element={<CajaPage />} />
      <Route path="/configuracion" element={<div>Respaldos de configuración</div>} />
    </Routes>
  </MemoryRouter>
);

const makeHookState = ({
  actorKey = 'admin:stable-admin',
  isStaff = false,
  isCloudCash = true,
  cajaActual = { id: 'cash-own', actor_key: actorKey, estado: 'abierta', monto_inicial: '100', entradas_efectivo: '0', salidas_efectivo: '0' },
  estadoCaja = 'open',
  aperturaPendiente = null
} = {}) => ({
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
  adminCashSessions: [],
  legacyAdminCashSessions: [],
  listCashSessionsForAudit: vi.fn(),
  getCashSessionDetailForAudit: vi.fn(),
  cerrarCajaAdministrativamente: fixtures.closeAdmin,
  adoptarCajaLegacy: vi.fn(),
  abrirCaja: vi.fn(),
  ajustarMontoInicial: vi.fn(),
  realizarAuditoriaYCerrar: fixtures.ownerClose,
  registrarMovimiento: vi.fn(),
  calcularTotalTeorico: vi.fn().mockResolvedValue('100'),
  registrarAjusteCaja: vi.fn(),
  sincronizarEstadoCaja: vi.fn(),
  obtenerResumenEstadistico: vi.fn(),
  descargarReporteCaja: vi.fn(),
  verificarExcesoLiquidez: vi.fn().mockResolvedValue(false),
  CAJA_CONFIG: { MAX_CASH_THRESHOLD: 50000 }
});

beforeEach(() => {
  vi.clearAllMocks();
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
    expect(document.querySelector('.caja-page__header')).toBeNull();
  });

  it('compares the stable actor key across both cash session field aliases', () => {
    expect(isCashSessionOwnedByActor({ actor_key: 'admin:a' }, { actorKey: 'admin:a' })).toBe(true);
    expect(isCashSessionOwnedByActor({ actorKey: 'staff:b' }, { actorKey: 'staff:b' })).toBe(true);
    expect(isCashSessionOwnedByActor({ actor_key: 'admin:a' }, { actorKey: 'admin:b' })).toBe(false);
    expect(isCashSessionOwnedByActor({ responsible_name: 'Administradora A' }, { actorKey: 'admin:a' })).toBe(false);
  });

  it('routes a cloud Admin closing their own stable session to the normal owner Corte', () => {
    fixtures.hookState = makeHookState({
      actorKey: 'admin:stable-admin',
      cajaActual: { id: 'cash-admin-own', actor_key: 'admin:stable-admin', estado: 'abierta', monto_inicial: '100' }
    });

    renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));

    expect(screen.getByRole('dialog', { name: 'Corte de caja del propietario' })).toBeVisible();
    expect(screen.queryByRole('dialog', { name: 'Auditoría administrativa' })).not.toBeInTheDocument();
    expect(fixtures.closeAdmin).not.toHaveBeenCalled();
  });

  it('refreshes the grouped attention after a confirmed Free/Local close', async () => {
    fixtures.hookState = makeHookState({
      actorKey: 'admin:stable-admin',
      isCloudCash: false,
      cajaActual: { id: 'cash-local-own', actor_key: 'admin:stable-admin', estado: 'abierta', monto_inicial: '100' }
    });
    const dispatchSpy = vi.spyOn(window, 'dispatchEvent');

    renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));

    await waitFor(() => {
      expect(fixtures.ownerClose).toHaveBeenCalledWith('100', '0', '');
      expect(fixtures.showMessage).toHaveBeenCalledWith(
        expect.stringContaining('Efectivo teórico: $140.00'),
        expect.any(Function),
        expect.objectContaining({
          type: 'success',
          title: 'Corte guardado',
          confirmButtonText: 'Aceptar',
          showCancel: false,
          isDismissible: true
        })
      );
      expect(dispatchSpy.mock.calls.some(([event]) => event.type === 'lanzo:cash-sync-updated')).toBe(true);
    });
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
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));

    await waitFor(() => {
      expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
      expect(backupManager.backup).toHaveBeenCalledWith({
        reason: 'cash_close',
        manual: true,
        includeBlob: true
      });
      expect(uploadBackup).toHaveBeenCalledTimes(1);
      expect(fixtures.showMessage).toHaveBeenCalledWith(
        expect.stringContaining('El respaldo local quedó guardado, pero no se confirmó la subida a Google Drive.'),
        expect.any(Function),
        expect.objectContaining({
          type: 'warning',
          title: 'Corte guardado'
        })
      );
    });
  });

  it('keeps the financial close confirmed and gives the supported action for a locked backup', async () => {
    backupManager.backup.mockRejectedValue(Object.assign(new Error('BACKUP_SESSION_LOCKED'), {
      code: 'BACKUP_SESSION_LOCKED'
    }));

    renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));

    await waitFor(() => {
      expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
      expect(fixtures.showMessage).toHaveBeenCalledWith(
        expect.stringContaining('No se creó el respaldo porque la sesión de respaldo está bloqueada. Desbloquea la copia local con su PIN en Configuración > Respaldos'),
        expect.any(Function),
        expect.objectContaining({
          type: 'warning',
          title: 'Corte guardado'
        })
      );
    });
  });

  it('confirms the first Local cut without requesting a PIN that does not exist, and opens setup without closing again', async () => {
    fixtures.hookState = makeHookState({ isCloudCash: false });
    backupManager.backup.mockRejectedValue(new Error('BACKUP_NOT_CONFIGURED'));
    renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));
    await waitFor(() => expect(fixtures.showMessage).toHaveBeenCalledWith(
      expect.stringContaining('No se creó el respaldo porque todavía no has configurado el PIN.'),
      expect.any(Function),
      expect.objectContaining({
        title: 'Corte guardado', type: 'warning',
        extraButton: expect.objectContaining({ text: 'Configurar respaldo' })
      })
    ));
    const [message, , options] = fixtures.showMessage.mock.calls.at(-1);
    expect(message).toContain('Diferencia: $0.00');
    expect(message).toContain('No necesitas repetir el corte.');
    expect(message).not.toContain('Desbloquea');
    expect(message).not.toContain('Respaldo creado');
    expect(screen.queryByRole('dialog', { name: 'Corte de caja del propietario' })).not.toBeInTheDocument();
    await act(async () => options.extraButton.action());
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
    await waitFor(() => expect(fixtures.showMessage).toHaveBeenCalledWith(
      expect.stringContaining('No necesitas repetir el corte.'),
      expect.any(Function),
      expect.objectContaining({ extraButton: expect.objectContaining({ text: 'Desbloquear respaldo' }) })
    ));
    await act(async () => fixtures.showMessage.mock.calls.at(-1)[2].extraButton.action());
    expect(screen.getByText('Respaldos de configuración')).toBeVisible();
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
  });

  it('does not expose a backup-settings action to an actor without backup access', async () => {
    fixtures.canAccessBackup = false;
    backupManager.backup.mockRejectedValue(new Error('BACKUP_NOT_CONFIGURED'));
    renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));
    await waitFor(() => expect(fixtures.showMessage).toHaveBeenCalledWith(
      expect.stringContaining('Pide a una persona con permiso de respaldos'),
      expect.any(Function),
      expect.objectContaining({ title: 'Corte guardado' })
    ));
    expect(fixtures.showMessage.mock.calls.at(-1)[2]).not.toHaveProperty('extraButton');
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
  });

  it.each([{ success: false }, { success: true, skipped: true }, { success: true }])('does not claim creation without a confirmed file (%j)', async (result) => {
    backupManager.backup.mockResolvedValue(result);
    renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));
    await waitFor(() => expect(fixtures.showMessage).toHaveBeenCalledWith(
      expect.stringContaining('No se confirmó la creación de un archivo de respaldo.'),
      expect.any(Function),
      expect.objectContaining({ title: 'Corte guardado', type: 'warning' })
    ));
    expect(fixtures.showMessage.mock.calls.at(-1)[0]).not.toContain('Respaldo creado correctamente.');
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
    expect(uploadBackup).not.toHaveBeenCalled();
  });

  it('prevents repeated close clicks while a confirmed cut is generating a file', async () => {
    let finishBackup;
    backupManager.backup.mockReturnValue(new Promise(resolve => { finishBackup = resolve; }));
    fixtures.hookState = makeHookState({ isCloudCash: false });
    renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    const confirm = screen.getByRole('button', { name: 'Confirmar cierre local' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(backupManager.backup).toHaveBeenCalledTimes(1));
    fireEvent.click(confirm);
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
    await act(async () => finishBackup({ success: true, fileName: 'cash-close.lzbk' }));
    expect(fixtures.showMessage).toHaveBeenCalledWith(
      expect.stringContaining('Respaldo creado correctamente.'),
      expect.any(Function),
      expect.objectContaining({ title: 'Corte guardado', type: 'success' })
    );
    expect(screen.queryByRole('dialog', { name: 'Corte de caja del propietario' })).not.toBeInTheDocument();
    expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
  });

  it('reports partial backup coverage while preserving the completed cash close', async () => {
    backupManager.backup.mockResolvedValue({ success: true, fileName: 'partial.lzbk', warnings: ['PARTIAL_COVERAGE'] });

    renderCajaPage();
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));

    await waitFor(() => {
      expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
      expect(fixtures.showMessage).toHaveBeenCalledWith(
        expect.stringContaining('Respaldo local generado con cobertura parcial'),
        expect.any(Function),
        expect.objectContaining({
          type: 'warning',
          title: 'Corte guardado'
        })
      );
    });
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
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));

    await waitFor(() => {
      expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
      expect(fixtures.showMessage).toHaveBeenCalledWith(
        expect.stringContaining('El respaldo local y la subida a Google Drive quedaron confirmados, pero la limpieza de copias anteriores está pendiente'),
        expect.any(Function),
        expect.objectContaining({
          type: 'warning',
          title: 'Corte guardado'
        })
      );
    });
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
    fireEvent.click(screen.getByRole('button', { name: 'Corte de caja' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cierre local' }));

    await waitFor(() => {
      expect(fixtures.ownerClose).toHaveBeenCalledTimes(1);
      expect(fixtures.showMessage).toHaveBeenCalledWith(
        expect.stringContaining('El respaldo local se guardó. No se pudo determinar si Google Drive terminó la transferencia; revisa Drive antes de volver a intentarlo.'),
        expect.any(Function),
        expect.objectContaining({
          type: 'warning',
          title: 'Corte guardado'
        })
      );
    });
    expect(fixtures.closeAdmin).not.toHaveBeenCalled();
  });

  it('routes Staff closing their own stable session to the normal owner Corte', () => {
    fixtures.hookState = makeHookState({
      actorKey: 'staff:stable-staff',
      isStaff: true,
      cajaActual: { id: 'cash-staff-own', actorKey: 'staff:stable-staff', estado: 'abierta', monto_inicial: '100' }
    });

    renderCajaPage();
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
    expect(fixtures.showMessage).toHaveBeenCalledWith('Cierre administrativo completado.', null, { type: 'success' });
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
