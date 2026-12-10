import { registerAdminUpdateBlocker } from '../pwa/adminUpdateSafety';
import { usePublishBotScreen } from '../hooks/useBotScreenContext';
// src/pages/CajaPage.jsx
import { useState, useEffect, useMemo, useCallback, useRef, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { AlertTriangle, Clock3, LockKeyhole } from 'lucide-react';
import { useCaja } from '../hooks/useCaja';
import { actorRuntimeController } from '../services/auth/actorRuntimeController';
import { useModal } from '../hooks/useModal';
import { useRecentActivity } from '../hooks/useRecentActivity';
import AuditModal from '../components/common/AuditModal';
import { showConfirmModal, showMessageModal } from '../services/utils';
import {
  downloadBackupSmart,
  BACKUP_ABORT_REASON,
  BACKUP_WARNING_BLOB_PERF,
  BACKUP_WARNING_PARTIAL_COVERAGE
} from '../services/dataTransfer';
import { backupManager } from '../services/backup/backupManager';
import { useSettingsAccess } from '../services/auth/useSettingsAccess';
import { LOCAL_BACKUP_ROUTE } from '../utils/backupRuntimeNotice';
import * as googleDriveService from '../services/googleDriveService';
import { Money } from '../utils/moneyMath';
import { resolveCashSessionAmounts } from '../services/cajaProjection';
import { generateIdempotencyKey } from '../services/sync/idempotency';
import { useAppStore } from '../store/useAppStore';
import Logger from '../services/Logger';
import {
  canShowBusinessCashSummary,
  getCashSessionAge,
  getCashSessionStationLabel
} from '../services/cash/businessCashSummary';
import {
  getCashSessionAttentionDomId,
  getCashSessionAttentionTargetId,
  getNextCashSessionAgeTransitionAt
} from '../services/cash/cashSessionAgeAttention';
import { buildLegacyCashAdoptionConfirmation } from '../services/cash/cashDeviceLabel';
import { CASH_NETWORK_UNAVAILABLE_MESSAGE } from '../services/cash/cashNetwork';

// Componentes de secciones
import {
  CajaStatusCard,
  CajaActionsCard,
  CajaMovementsList,
  CajaHistoryList,
  CajaStaffAuditPanel,
  CajaBusinessCashSummary,
  CajaAdminCashAuditModal,
  CajaPostDowngradeReconciliationPanel,
  CajaOpeningPanel,
  CajaLegacyCashTransition,
  FinancialDiagnosticsPanel,
  CajaSectionTabs
} from '../components/caja/sections';

// Componentes de modales
import {
  EditInitialModal,
  CashAdjustmentModal,
  CashEntryModal,
  CashExitModal,
  ResumenEstadisticoModal
} from '../components/caja/modals';

import './CajaPage.css';
import './CajaPage.redesign.css';

const CLOUD_CASH_READ_ONLY_MESSAGE = 'Caja cloud requiere conexión para proteger el dinero y evitar descuadres. Puedes consultar el último estado, pero no registrar movimientos.';
const CASH_SESSION_ATTENTION_REFRESH_EVENT = 'lanzo:cash-sync-updated';
const CASH_MOVEMENT_PENDING_MESSAGE = 'El resultado de esta operación no está confirmado. No la vuelvas a enviar; revisa su estado en Diagnóstico financiero antes de continuar.';
const CASH_MOVEMENT_SYNC_PENDING_MESSAGE = 'El movimiento se confirmó, pero la Caja todavía no se actualizó. No repitas la operación; revisa Diagnóstico financiero antes de continuar.';

const isAmbiguousCashMovementResult = (result) => [
  result,
  result?.error,
  result?.response,
  result?.response?.error,
  result?.response?.response,
  result?.response?.response?.error
].some((candidate) => (
  candidate?.isFinancialOperationAmbiguous
  || ['PENDING_RECEIPT', 'DISPATCHING'].includes(String(candidate?.financialStatus || '').toUpperCase())
));

const getCashMovementFinancialIntentId = (result) => [
  result?.financialIntentId,
  result?.error?.financialIntentId,
  result?.response?.financialIntentId,
  result?.response?.error?.financialIntentId,
  result?.response?.response?.financialIntentId,
  result?.response?.response?.error?.financialIntentId
].find(Boolean) || null;

const notifyCashSessionAttentionRefresh = () => {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(CASH_SESSION_ATTENTION_REFRESH_EVENT));
};

const CashNetworkRecoveryBanner = ({ onRetry, isRetrying = false }) => (
  <div className="ui-alert ui-alert--warning caja-network-recovery" role="alert" aria-live="polite">
    <div className="caja-network-recovery__content">
      <strong>No se puede verificar Caja</strong>
      <p>{CASH_NETWORK_UNAVAILABLE_MESSAGE}</p>
    </div>
    <button
      type="button"
      className="ui-button ui-button--secondary btn btn-secondary"
      onClick={onRetry}
      disabled={isRetrying}
    >
      {isRetrying ? 'Verificando…' : 'Reintentar verificación'}
    </button>
  </div>
);

const CajaLocalCashAgeNotice = ({
  enabled,
  cajaActual,
  isReadOnly,
  onReview,
  attentionSessionId
}) => {
  const [now, setNow] = useState(Date.now);
  const openedAt = cajaActual?.opened_at || cajaActual?.fecha_apertura;
  const sessionId = getCashSessionAttentionTargetId(cajaActual);
  const age = getCashSessionAge(openedAt, now);

  useEffect(() => {
    if (!enabled || !cajaActual) return undefined;
    const transitionAt = getNextCashSessionAgeTransitionAt([cajaActual], Date.now());
    if (!transitionAt) return undefined;
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.max(1, transitionAt - Date.now() + 25)
    );
    return () => window.clearTimeout(timer);
  }, [cajaActual, enabled, now]);

  if (!enabled || !cajaActual || age.level === 'normal' || age.level === 'unknown') return null;

  const needsReview = age.level === 'important' || age.level === 'review';
  const isAttentionTarget = Boolean(
    attentionSessionId && String(sessionId) === String(attentionSessionId)
  );
  const heading = age.level === 'review'
    ? 'Caja con revisión prioritaria'
    : needsReview
      ? 'Caja abierta que requiere revisión'
      : 'Caja abierta por más de 12 horas';
  const durationLabel = age.level === 'review'
    ? age.label + ' · ' + age.durationLabel
    : age.label;

  return (
    <section
      id={getCashSessionAttentionDomId(sessionId)}
      className={[
        'caja-session-age-notice',
        'caja-session-age-notice--' + age.level,
        isAttentionTarget ? 'caja-session-age-notice--attention-target' : ''
      ].filter(Boolean).join(' ')}
      role="status"
      tabIndex={isAttentionTarget ? -1 : undefined}
    >
      <div className="caja-session-age-notice__copy">
        <strong><AlertTriangle size={16} aria-hidden="true" />{heading}</strong>
        <span><Clock3 size={14} aria-hidden="true" /> {durationLabel}</span>
        <span>El turno no se cerrará hasta confirmar.</span>
      </div>
      {needsReview && (
        <button type="button" onClick={onReview} disabled={isReadOnly}>
          {isReadOnly ? 'Sin conexión' : 'Revisar corte'}
        </button>
      )}
    </section>
  );
};

const cashSessionActorKey = (cashSession) => cashSession?.actor_key || cashSession?.actorKey || null;

export const isCashSessionOwnedByActor = (cashSession, cashActor) => {
  const ownerActorKey = cashSessionActorKey(cashSession);
  const currentActorKey = cashActor?.actorKey || null;
  return Boolean(ownerActorKey && currentActorKey && ownerActorKey === currentActorKey);
};

const cashSessionStationLabel = (cashSession) => {
  return getCashSessionStationLabel(cashSession);
};

const cashSessionResponsibleLabel = (cashSession) => {
  const friendlyName = cashSession?.responsible_name
    || cashSession?.responsable_apertura
    || cashSession?.actor_name
    || cashSession?.responsibleName;
  if (friendlyName) return friendlyName;
  const ownerActorKey = cashSessionActorKey(cashSession);
  if (ownerActorKey?.startsWith('staff:')) return 'Personal';
  if (ownerActorKey?.startsWith('admin:')) return 'Administrador';
  return 'Otro usuario';
};

const formatCashAmount = (value) => `$${Money.toNumber(value || 0).toFixed(2)}`;

const formatCashDifference = (value) => {
  const difference = Money.init(value || 0);
  const sign = difference.gt(0) ? '+' : difference.lt(0) ? '-' : '';
  return `${sign}${formatCashAmount(difference.abs())}`;
};

const buildCashCloseSummary = (summary = {}) => {
  const lines = [
    'Corte guardado.',
    `Responsable: ${summary.responsable || 'Responsable no disponible'}`,
    `Estación: ${summary.estacion || 'No disponible'}`,
    `Efectivo teórico: ${formatCashAmount(summary.teorico)}`,
    `Efectivo contado: ${formatCashAmount(summary.contado)}`,
    `Diferencia: ${formatCashDifference(summary.diferencia)}`,
    `Fondo declarado para el siguiente turno: ${formatCashAmount(summary.fondoSiguiente)}`,
    'El siguiente responsable debe confirmar el efectivo físico recibido.'
  ];
  if (summary.comentarios) lines.push(`Comentario: ${summary.comentarios}`);
  return lines.join('\n');
};

const getBackupFailureCode = (error = {}) => error.code || error.message || error.name || 'BACKUP_FAILED';

const getBackupRecoveryLabel = (code) => code === 'BACKUP_NOT_CONFIGURED'
  ? 'Configurar respaldo'
  : code === 'BACKUP_SESSION_LOCKED' ? 'Desbloquear respaldo' : 'Revisar respaldos';

const getBackupFailureDetail = (code) => {
  const recovery = {
    BACKUP_NOT_CONFIGURED: 'No se creó el respaldo porque todavía no has configurado el PIN. Configura el respaldo en Configuración > Respaldos y genera una copia.',
    BACKUP_SESSION_LOCKED: 'No se creó el respaldo porque la sesión de respaldo está bloqueada. Desbloquea la copia local con su PIN en Configuración > Respaldos y vuelve a generar el respaldo.',
    BACKUP_FILE_NOT_CONFIRMED: 'No se confirmó la creación de un archivo de respaldo. Revisa su estado en Configuración > Respaldos.',
    BACKUP_PERMISSION_REQUIRED: 'Concede de nuevo el permiso de la carpeta local en Ajustes > Respaldos y vuelve a generar el respaldo.',
    BACKUP_TENANT_ACCESS_REQUIRED: 'Selecciona nuevamente el negocio activo y verifica el respaldo desde Ajustes > Respaldos.',
    BACKUP_TENANT_CONTEXT_STALE: 'El contexto del negocio cambió durante el respaldo. Vuelve al negocio correcto y verifica el respaldo desde Ajustes > Respaldos.',
    BACKUP_OPERATION_IN_PROGRESS: 'Espera a que termine el respaldo que ya está en curso y revisa su estado en Ajustes > Respaldos.',
    BACKUP_WORKER_UNAVAILABLE: 'Reinicia la aplicación y revisa el estado del respaldo en Ajustes > Respaldos.'
  };
  return recovery[code] || `El respaldo local no se completó (${code}). Revisa el estado del respaldo en Configuración > Respaldos.`;
};

export const getCashCloseBackupFailureMessage = (error = {}) => (
  `El cierre de caja se confirmó. ${getBackupFailureDetail(getBackupFailureCode(error))} No necesitas repetir el corte.`
);

const hasCreatedBackupFile = (result) => result?.success === true
  && !result.skipped && typeof result.fileName === 'string' && result.fileName.trim().length > 0;

/**
 * CajaPage - Orquestador principal de la página de Caja
 *
 * Responsabilidad exclusiva:
 * 1. Consumir estado global (useCaja, useAppStore)
 * 2. Gestionar visibilidad de modales
 * 3. Proveer estado y callbacks a componentes hijos
 *
 * NO contiene:
 * - Lógica de filtrado/paginación (encapsulada en secciones)
 * - JSX que supere las 50 líneas en el return principal
 * - Estados de UI locales que no sean de visibilidad de modales
 */
export default function CajaPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const settingsAccess = useSettingsAccess();

  // ============================================================
  // ESTADO GLOBAL (useCaja)
  // ============================================================
  const {
    cajaActual,
    historialCajas,
    movimientosCaja,
    isLoading,
    estadoCaja,
    aperturaPendiente,
    error,
    totalesTurno,
    isCloudCash,
    isCloudCashReadOnly,
    networkUnavailable,
    stateKnown,
    financialCode,
    isRetrying,
    cashActor,
    adminCashSessions,
    legacyAdminCashSessions,
    readCashHistory,
    listCashSessionsForAudit,
    getCashSessionDetailForAudit,
    cerrarCajaAdministrativamente,
    adoptarCajaLegacy,
    abrirCaja,
    ajustarMontoInicial,
    realizarAuditoriaYCerrar,
    registrarMovimiento,
    calcularTotalTeorico,
    registrarAjusteCaja,
    sincronizarEstadoCaja,
    reintentarVerificacion,
    obtenerResumenEstadistico,
    descargarReporteCaja,
    verificarExcesoLiquidez,
    CAJA_CONFIG
  } = useCaja();

  // ============================================================
  // ESTADO GLOBAL (useAppStore)
  // ============================================================
  const cashHistoryGeneration = useSyncExternalStore(
    actorRuntimeController.subscribe,
    () => actorRuntimeController.getState().generation
  );
  const isBackupLoading = useAppStore((state) => state.isBackupLoading);
  const businessTimezone = useAppStore((state) => state.companyProfile?.timezone || null);
  const setBackupLoading = useAppStore((state) => state.setBackupLoading);
  const driveAuthValue = useAppStore((state) => state[['drive', 'Access', 'Token'].join('')]);
  const driveExpiryValue = useAppStore((state) => state[['drive', 'Token', 'ExpiresAt'].join('')]);
  const isDriveConnected = useAppStore((state) => state.isDriveConnected);
  const needsDriveReauth = useAppStore((state) => state.needsDriveReauth);
  const markDriveNeedsReauth = useAppStore((state) => state.markDriveNeedsReauth);

  // ============================================================
  // HOOKS PERSONALIZADOS
  // ============================================================
  const { lastActivity } = useRecentActivity();

  // ============================================================
  // ESTADOS DE UI - VISIBILIDAD DE MODALES
  // ============================================================
  const [isAuditOpen, setIsAuditOpen] = useState(false);
  const cashCloseInFlightRef = useRef(false);
  const cashMovementInFlightRef = useRef(false);
  const pendingCashFinancialIntentIdRef = useRef(null);
  const [cashMovementState, setCashMovementState] = useState('idle');
  const [cashMovementMessage, setCashMovementMessage] = useState('');
  const [cashMovementMessageType, setCashMovementMessageType] = useState('error');
  const [resumenData, setResumenData] = useState(null);
  const [lastSyncTime, setLastSyncTime] = useState(null);
  const [reviewCashSessionId, setReviewCashSessionId] = useState(null);
  const [activeSection, setActiveSection] = useState('turno');
  const [visitedSections, setVisitedSections] = useState(() => new Set(['turno']));
  const [sectionContextKey, setSectionContextKey] = useState(null);
  const [hasOpenedStaffAudit, setHasOpenedStaffAudit] = useState(false);
  const [cashSessionAttentionRequest, setCashSessionAttentionRequest] = useState(null);
  const [attentionSessionId, setAttentionSessionId] = useState(null);
  const [cashAttentionFocusToken, setCashAttentionFocusToken] = useState(0);
  const handledCashAttentionLocationKeyRef = useRef(null);
  const focusedCashAttentionRef = useRef(null);

  // Hooks de modales para cada modal
  const editInitialModal = useModal();
  const cashEntryModal = useModal();
  const cashExitModal = useModal();
  const cashAdjustmentModal = useModal();

  // Estado para modal de resumen (no usa useModal porque tiene data asociada)
  const [showResumen, setShowResumen] = useState(false);
  const financialFormOpen = editInitialModal.isOpen || cashEntryModal.isOpen
    || cashExitModal.isOpen || cashAdjustmentModal.isOpen || isAuditOpen
    || (Boolean(reviewCashSessionId) && !isCloudCashReadOnly)
    || cashMovementState !== 'idle';
  useEffect(() => {
    if (!financialFormOpen) return undefined;
    return registerAdminUpdateBlocker('Completa o cierra el formulario de Caja antes de actualizar.');
  }, [financialFormOpen]);


  // ============================================================
  // ESTADOS PARA CÁLCULOS DERIVADOS
  // ============================================================
  const [excesoLiquidez, setExcesoLiquidez] = useState(false);
  const [porcentajeLiquidez, setPorcentajeLiquidez] = useState(0);

  // ============================================================
  // CÁLCULO MEMOIZADO DEL TOTAL TEÓRICO
  // ============================================================
  const totalTeorico = useMemo(() => {
    if (!cajaActual) return 0;
    return Money.toNumber(
      resolveCashSessionAmounts(cajaActual, totalesTurno, { isCloudCash }).totalTeorico
    );
  }, [cajaActual, totalesTurno, isCloudCash]);

  const handleRetryVerification = useCallback(
    () => (reintentarVerificacion
      ? reintentarVerificacion()
      : sincronizarEstadoCaja({ force: true })),
    [reintentarVerificacion, sincronizarEstadoCaja]
  );
  const operationDisabled = isBackupLoading || isCloudCashReadOnly || networkUnavailable || stateKnown === false;
  const cashMovementDisabled = operationDisabled || cashMovementState !== 'idle';
  const showAdminAuditPanel = Boolean(isCloudCash && !cashActor?.isStaff && listCashSessionsForAudit);
  const canUseOwnerClose = !isCloudCash || isCashSessionOwnedByActor(cajaActual, cashActor);
  const showBusinessCashSummary = canShowBusinessCashSummary({
    isCloudCash,
    isReadOnly: isCloudCashReadOnly,
    cashActor,
    adminOpenSessions: adminCashSessions
  });
  const cajaSections = [
    { id: 'turno', label: 'Turno' },
    { id: 'movimientos', label: 'Movimientos' },
    { id: 'historial', label: 'Historial' },
    ...(showBusinessCashSummary ? [{ id: 'negocio', label: 'Negocio' }] : [])
  ];
  const cajaSectionContextKey = [
    cashActor?.actorKey || 'no-actor',
    isCloudCash ? 'cloud' : 'local',
    showBusinessCashSummary ? 'business' : 'standard'
  ].join(':');
  const hasSectionContextChanged = sectionContextKey !== cajaSectionContextKey;
  const visibleVisitedSections = useMemo(
    () => (hasSectionContextChanged ? new Set(['turno']) : visitedSections),
    [hasSectionContextChanged, visitedSections]
  );
  const activeCajaSection = hasSectionContextChanged
    ? 'turno'
    : cajaSections.some((section) => section.id === activeSection) ? activeSection : 'turno';
  usePublishBotScreen('/caja', activeCajaSection);

  useEffect(() => {
    if (!hasSectionContextChanged) return;
    setSectionContextKey(cajaSectionContextKey);
    setActiveSection('turno');
    setVisitedSections(new Set(['turno']));
    setHasOpenedStaffAudit(false);
  }, [cajaSectionContextKey, hasSectionContextChanged]);

  useEffect(() => {
    const request = location.state?.cashSessionAttention;
    if (!request || handledCashAttentionLocationKeyRef.current === location.key) return;
    handledCashAttentionLocationKeyRef.current = location.key;
    setCashSessionAttentionRequest({
      section: request.section === 'negocio' ? 'negocio' : 'turno',
      sessionId: request.sessionId || null
    });
    setAttentionSessionId(request.sessionId || null);
    setCashAttentionFocusToken((current) => current + 1);

    const nextState = { ...(location.state || {}) };
    delete nextState.cashSessionAttention;
    navigate(location.pathname + location.search + location.hash, {
      replace: true,
      state: Object.keys(nextState).length ? nextState : null
    });
  }, [location.hash, location.key, location.pathname, location.search, location.state, navigate]);

  useEffect(() => {
    if (!cashSessionAttentionRequest) return;
    if (
      cashSessionAttentionRequest.section === 'negocio' &&
      !showBusinessCashSummary &&
      (isLoading || estadoCaja === 'loading')
    ) return;

    const nextSection = cashSessionAttentionRequest.section === 'negocio' && showBusinessCashSummary
      ? 'negocio'
      : 'turno';
    setActiveSection(nextSection);
    setVisitedSections((previous) => {
      if (previous.has(nextSection)) return previous;
      const nextVisited = new Set(previous);
      nextVisited.add(nextSection);
      return nextVisited;
    });
    setCashSessionAttentionRequest(null);
  }, [
    cashSessionAttentionRequest,
    estadoCaja,
    isLoading,
    showBusinessCashSummary
  ]);

  useEffect(() => {
    if (!attentionSessionId) return;
    if (isCloudCash && (
      activeCajaSection !== 'negocio' ||
      !showBusinessCashSummary ||
      !visibleVisitedSections.has('negocio')
    )) return;
    if (!isCloudCash && activeCajaSection !== 'turno') return;

    const focusKey = cashAttentionFocusToken + ':' + attentionSessionId;
    if (focusedCashAttentionRef.current === focusKey) return;
    const targetId = getCashSessionAttentionDomId(attentionSessionId);
    const target = targetId ? document.getElementById(targetId) : null;
    if (!target) return;

    focusedCashAttentionRef.current = focusKey;
    target.focus?.({ preventScroll: true });
    target.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, [
    activeCajaSection,
    adminCashSessions,
    attentionSessionId,
    cajaActual,
    cashAttentionFocusToken,
    isCloudCash,
    showBusinessCashSummary,
    visibleVisitedSections
  ]);

  const handleSectionChange = (nextSection) => {
    if (!cajaSections.some((section) => section.id === nextSection)) return;
    setActiveSection(nextSection);
    setVisitedSections((previous) => {
      if (previous.has(nextSection)) return previous;
      const nextVisited = new Set(previous);
      nextVisited.add(nextSection);
      return nextVisited;
    });
  };

  const handleReviewPendingCashMovement = () => {
    cashEntryModal.close();
    cashExitModal.close();
    cashAdjustmentModal.close();
    handleSectionChange(showBusinessCashSummary ? 'negocio' : 'turno');
  };

  const handleFinancialIntentUpdated = (diagnostic) => {
    const pendingIntentId = pendingCashFinancialIntentIdRef.current;
    if (!pendingIntentId || diagnostic?.intentId !== pendingIntentId) return;

    const financialStatus = String(diagnostic?.financialStatus || '').toUpperCase();
    const projectionStatus = String(diagnostic?.projectionStatus || '').toUpperCase();
    const isConfirmed = financialStatus === 'ABORTED'
      || (financialStatus === 'COMPLETED' && ['APPLIED', 'NOT_REQUIRED'].includes(projectionStatus));
    if (!isConfirmed) return;

    pendingCashFinancialIntentIdRef.current = null;
    cashMovementInFlightRef.current = false;
    setCashMovementState('idle');
    setCashMovementMessage('El estado de la operación está confirmado. Revisa el efectivo actualizado antes de iniciar otro movimiento.');
    setCashMovementMessageType('success');
    Promise.resolve(sincronizarEstadoCaja({ force: true })).catch(() => {});
  };

  const handleAdoptLegacyCashSession = async (session) => {
    if (!session || isCloudCashReadOnly) return;
    const confirmed = await showConfirmModal(
      buildLegacyCashAdoptionConfirmation(session),
      { title: 'Continuar caja anterior', confirmButtonText: 'Continuar esta caja', cancelButtonText: 'Cancelar' }
    );
    if (!confirmed) return;
    const result = await adoptarCajaLegacy(session.id, session.server_version || null);
    if (result?.success) showMessageModal('La caja fue vinculada a tu identidad. Las demás cajas anteriores siguen pendientes de revisión.', null, { type: 'success' });
    else showMessageModal(result?.message || 'No se pudo continuar la caja anterior.', null, { type: 'error' });
  };

  const handlePrimaryCashClose = () => {
    if (cashMovementInFlightRef.current || cashCloseInFlightRef.current || operationDisabled) return;
    if (canUseOwnerClose) {
      setIsAuditOpen(true);
      return;
    }

    showMessageModal(
      cashActor?.isStaff
        ? 'Esta caja pertenece a otro usuario. No puedes tomarla ni cerrarla; debe cerrarla su responsable o un administrador.'
        : 'Esta caja pertenece a otro usuario. Para conciliarla, selecciónala desde la revisión administrativa de cajas.',
      null,
      { type: 'warning' }
    );
  };

  const handleAdminCashAuditClose = (result = null) => {
    setReviewCashSessionId(null);
    if (result?.closed) {
      notifyCashSessionAttentionRefresh();
      showMessageModal(
        result.syncPending
          ? 'Cierre administrativo confirmado. La actualización local está pendiente; verifica la Caja nuevamente.'
          : 'Cierre administrativo completado.',
        null,
        { type: result.syncPending ? 'warning' : 'success' }
      );
    }
  };

  // ============================================================
  // KEYBOARD SHORTCUTS
  // ============================================================
  useEffect(() => {
    const handleKeyDown = (e) => {
      const tagName = document.activeElement?.tagName?.toLowerCase();
      const isInput = tagName === 'input' || tagName === 'textarea';

      // Alt+R: Refrescar estado de caja
      if (e.altKey && (e.key === 'r' || e.key === 'R')) {
        if (!isInput) {
          e.preventDefault();
          Promise.resolve(handleRetryVerification()).then(() => {
            setLastSyncTime(new Date());
            showMessageModal('Verificación de caja solicitada.', null, { type: 'success' });
          }).catch((retryError) => {
            Logger.warn('No se pudo solicitar la verificación de caja', retryError);
          });
        }
      }

      // Ctrl+Shift+E: Nueva entrada
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'E') {
        e.preventDefault();
        if (!cashMovementDisabled) cashEntryModal.open();
      }

      // Ctrl+Shift+S: Nueva salida
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'S') {
        e.preventDefault();
        if (!cashMovementDisabled) cashExitModal.open();
      }

      // Escape: Cerrar modales
      if (e.key === 'Escape' && !isInput) {
        if (
          editInitialModal.isOpen ||
          cashEntryModal.isOpen ||
          cashExitModal.isOpen ||
          cashAdjustmentModal.isOpen ||
          isAuditOpen
        ) {
          return;
        }
        setShowResumen(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    cashMovementDisabled,
    handleRetryVerification,
    editInitialModal,
    cashEntryModal,
    cashExitModal,
    cashAdjustmentModal,
    isAuditOpen
  ]);

  // ============================================================
  // AUTO-REFRESH PERIÓDICO
  // ============================================================
  useEffect(() => {
    if (networkUnavailable || (isCloudCash && stateKnown === false)) return undefined;
    const interval = setInterval(() => {
      Promise.resolve(sincronizarEstadoCaja()).then((result) => {
        if (!result?.networkUnavailable) setLastSyncTime(new Date());
      }).catch(() => {});
    }, 30000); // 30 segundos

    return () => clearInterval(interval);
  }, [isCloudCash, networkUnavailable, stateKnown, sincronizarEstadoCaja]);

  // ============================================================
  // VERIFICAR EXCESO DE LIQUIDEZ
  // ============================================================
  useEffect(() => {
    const checkExceso = async () => {
      if (cajaActual && verificarExcesoLiquidez) {
        const tieneExceso = await verificarExcesoLiquidez();
        setExcesoLiquidez(tieneExceso);
      }

      if (cajaActual) {
        const totalTeorico = await calcularTotalTeorico();
        const totalSafe = Money.init(totalTeorico);
        const porcentaje = Money.multiply(
          Money.divide(totalSafe, CAJA_CONFIG?.MAX_CASH_THRESHOLD || 50000),
          100
        );
        setPorcentajeLiquidez(Money.toNumber(porcentaje));
      }
    };
    checkExceso();
  }, [cajaActual, totalesTurno, verificarExcesoLiquidez, calcularTotalTeorico, CAJA_CONFIG]);

  // ============================================================
  // HANDLERS
  // ============================================================

  const runCashMovement = async ({ operation, submit, onSuccess, failureMessage }) => {
    if (operationDisabled || cashMovementInFlightRef.current) return;
    cashMovementInFlightRef.current = true;
    setCashMovementState('submitting');
    setCashMovementMessage('');

    const idempotencyKey = generateIdempotencyKey({
      entityType: 'cash_session',
      operation,
      entityId: cajaActual?.id || 'active',
      prefix: 'cash_movement'
    });
    let keepLocked = false;
    try {
      const result = await submit(idempotencyKey);
      if (isAmbiguousCashMovementResult(result)) {
        keepLocked = true;
        pendingCashFinancialIntentIdRef.current = getCashMovementFinancialIntentId(result);
        setCashMovementState('pending_receipt');
        setCashMovementMessage(CASH_MOVEMENT_PENDING_MESSAGE);
        setCashMovementMessageType('pending');
        return;
      }

      if (result?.syncPending) {
        keepLocked = true;
        pendingCashFinancialIntentIdRef.current = getCashMovementFinancialIntentId(result);
        setCashMovementState('pending_receipt');
        setCashMovementMessage(CASH_MOVEMENT_SYNC_PENDING_MESSAGE);
        setCashMovementMessageType('pending');
        return;
      }

      if (result !== true && result?.success !== true) {
        setCashMovementMessage(result?.message || result?.error?.message || failureMessage);
        setCashMovementMessageType('error');
        return;
      }

      setCashMovementMessage('');
      await onSuccess(result === true ? { success: true } : result);
    } catch (movementError) {
      if (isAmbiguousCashMovementResult(movementError)) {
        keepLocked = true;
        pendingCashFinancialIntentIdRef.current = getCashMovementFinancialIntentId(movementError);
        setCashMovementState('pending_receipt');
        setCashMovementMessage(CASH_MOVEMENT_PENDING_MESSAGE);
        setCashMovementMessageType('pending');
        return;
      }
      setCashMovementMessage(movementError?.message || failureMessage);
      setCashMovementMessageType('error');
    } finally {
      if (!keepLocked) {
        cashMovementInFlightRef.current = false;
        setCashMovementState('idle');
      }
    }
  };

  const handleEntradaSubmit = async (event) => {
    event.preventDefault();
    const monto = event.currentTarget.elements['entrada-monto-input'].value;
    const concepto = event.currentTarget.elements['entrada-concepto-input'].value;
    await runCashMovement({
      operation: 'manual_entry',
      submit: (idempotencyKey) => registrarMovimiento('entrada', monto, concepto, { idempotencyKey }),
      failureMessage: 'No se pudo registrar la entrada. Revisa el monto y el concepto.',
      onSuccess: async (result) => {
        cashEntryModal.close();
        showMessageModal(
          result?.refreshPending
            ? 'Entrada confirmada. La vista de Caja no se actualizó; actualiza el estado y verifica el saldo antes de continuar.'
            : 'Entrada registrada correctamente.',
          null,
          { type: result?.refreshPending ? 'warning' : 'success' }
        );
      }
    });
  };

  const handleSalidaSubmit = async (event) => {
    event.preventDefault();
    const monto = event.currentTarget.elements['salida-monto-input'].value;
    const concepto = event.currentTarget.elements['salida-concepto-input'].value;
    await runCashMovement({
      operation: 'manual_exit',
      submit: (idempotencyKey) => registrarMovimiento('salida', monto, concepto, { idempotencyKey }),
      failureMessage: 'No se pudo registrar la salida. Revisa el monto, el concepto y el saldo disponible.',
      onSuccess: async (result) => {
        cashExitModal.close();
        showMessageModal(
          result?.refreshPending
            ? 'Salida confirmada. La vista de Caja no se actualizó; actualiza el estado y verifica el saldo antes de continuar.'
            : 'Salida registrada correctamente.',
          null,
          { type: result?.refreshPending ? 'warning' : 'success' }
        );
      }
    });
  };

  const handleAjusteSubmit = async (montoFisicoReal, comentario) => {
    await runCashMovement({
      operation: 'manual_adjustment',
      submit: (idempotencyKey) => registrarAjusteCaja(montoFisicoReal, comentario, { idempotencyKey }),
      failureMessage: 'No se pudo registrar el ajuste. Revisa el conteo y el comentario.',
      onSuccess: async (resultado) => {
        if (resultado.noChange) {
          showMessageModal('El conteo coincide con el total teórico. No se registró ajuste ni se guardó comentario.');
          cashAdjustmentModal.close();
          return;
        }

        const esEntrada = resultado.tipo === 'ajuste_entrada';
        const tipoLabel = esEntrada ? 'Ajuste de entrada' : 'Ajuste de salida';
        const montoAjuste = Money.toNumber(resultado.monto_ajuste || 0).toFixed(2);
        showMessageModal(
          resultado.refreshPending
            ? `Ajuste confirmado: ${tipoLabel} por $${montoAjuste}. La vista de Caja no se actualizó; actualiza el estado y verifica el saldo antes de continuar.`
            : `Ajuste registrado: ${tipoLabel} por $${montoAjuste}.`,
          null,
          { type: resultado.refreshPending ? 'warning' : 'success' }
        );
        cashAdjustmentModal.close();
      }
    });
  };

  const handleActionableError = (errorObj) => {
    const { message, details } = errorObj;
    if (details.actionable === 'SUGGEST_RELOAD') {
      showMessageModal(message, () => window.location.reload(), { confirmButtonText: 'Recargar Página' });
    } else {
      showMessageModal(message, null, { type: 'error' });
    }
  };

  const showBackupPerformanceWarning = (backupResult) => {
    if (backupResult.warnings?.includes(BACKUP_WARNING_BLOB_PERF)) {
      showMessageModal(
        'Aviso: Respaldo generado en modo compatible (Blob). En bases grandes puede tardar mas.',
        null,
        { type: 'warning' }
      );
    }
  };

  const handleVerResumen = async () => {
    if (obtenerResumenEstadistico) {
      try {
        const data = await obtenerResumenEstadistico();
        setResumenData(data);
        setShowResumen(true);
      } catch (error) {
        Logger.error('Error obteniendo resumen:', error);
        showMessageModal('Error al cargar el resumen estadístico.', null, { type: 'error' });
      }
    }
  };

  const getBackupRecoveryAction = (code) => {
    if (!settingsAccess.canAccessSection('backup')) return {};
    return {
      extraButton: {
        text: getBackupRecoveryLabel(code),
        action: () => {
          // Settings revalidates access on entry. Do not carry an old
          // actor's modal action into a new session.
          if (actorRuntimeController.getState().generation === cashHistoryGeneration) {
            navigate(LOCAL_BACKUP_ROUTE);
          }
        }
      }
    };
  };

  const handleAuditConfirm = async (montoFisicoTotal, montoFondoSiguienteTurno, comentarios) => {
    if (operationDisabled || cashCloseInFlightRef.current) return;
    cashCloseInFlightRef.current = true;
    setBackupLoading(true);

    try {
      const result = await realizarAuditoriaYCerrar(montoFisicoTotal, montoFondoSiguienteTurno, comentarios);

      if (!result.success) {
        if (result.error && result.error.details) {
          handleActionableError(result.error);
        } else {
          showMessageModal(`Error al cerrar caja: ${result.error}`, null, { type: 'error' });
        }
        return;
      }

      // Confirm the financial result immediately, independently of how long
      // the encrypted file or optional Drive upload takes.
      showMessageModal('Corte guardado.', null, { type: 'success' });
      let backupSummary = 'No se completó el respaldo automático.';
      let backupWarning = true;
      let backupFailureCode = 'BACKUP_FAILED';
      try {
        const hasValidDriveSession = Boolean(
          isDriveConnected
          && driveAuthValue
          && driveExpiryValue
          && driveExpiryValue > Date.now()
        );

        if (isDriveConnected && !hasValidDriveSession) {
          markDriveNeedsReauth();
        }

        const backupResult = await backupManager.backup({
          reason: 'cash_close',
          manual: true,
          includeBlob: hasValidDriveSession
        });

        if (hasCreatedBackupFile(backupResult)) {
          showBackupPerformanceWarning(backupResult);
          const partialCoverage = backupResult.warnings?.includes(BACKUP_WARNING_PARTIAL_COVERAGE);
          backupWarning = Boolean(partialCoverage);
          backupSummary = partialCoverage
            ? 'Respaldo local generado con cobertura parcial: hay operaciones protegidas pendientes de conciliación. Resuelve esas operaciones por su vía FIN01 y genera una copia completa después.'
            : 'Respaldo creado correctamente.';

          if (hasValidDriveSession) {
            try {
              const driveResult = await googleDriveService.uploadBackup(
                driveAuthValue,
                backupResult.blob,
                backupResult.fileName
              );
              if (driveResult?.uploadStatus === 'verification_pending') {
                backupWarning = true;
                backupSummary = driveResult.transferStatus === 'pending'
                  ? 'El respaldo local se guardó. No se pudo determinar si Google Drive terminó la transferencia; revisa Drive antes de volver a intentarlo.'
                  : driveResult.transferStatus === 'not_started'
                    ? 'El respaldo local se guardó. No se pudo iniciar una sesión utilizable en Google Drive; revisa Drive antes de volver a intentarlo.'
                    : driveResult.transferStatus === 'failed'
                      ? 'El respaldo local se guardó. La sesión de subida expiró y no se pudo completar la transferencia; revisa Drive antes de volver a intentarlo.'
                    : driveResult.verificationStatus === 'failed'
                      ? 'El respaldo local se guardó. Google Drive terminó la transferencia, pero el nombre, el negocio o el tamaño remoto no coincidieron. Se conservaron las copias anteriores; revisa Drive antes de volver a intentarlo.'
                      : 'El respaldo local se guardó. Google Drive terminó la transferencia, pero la verificación remota quedó pendiente. Revisa Drive antes de volver a intentarlo.';
              } else if (driveResult?.uploadStatus !== 'confirmed') {
                throw new Error('DRIVE_UPLOAD_UNCONFIRMED');
              } else if (driveResult.cleanupStatus === 'pending') {
                backupWarning = true;
                backupSummary = driveResult.cleanupReason === 'reauth_required'
                  ? 'El respaldo local y la subida a Google Drive quedaron confirmados. La sesión expiró antes de limpiar copias anteriores; se conservaron. Reconecta para reintentar la limpieza.'
                  : 'El respaldo local y la subida a Google Drive quedaron confirmados, pero la limpieza de copias anteriores está pendiente; se conservaron.';
              } else {
                backupSummary = partialCoverage
                  ? 'Respaldo local generado con cobertura parcial y guardado en Google Drive. Hay operaciones protegidas pendientes de conciliación; genera una copia completa después de resolverlas por su vía FIN01.'
                  : 'Respaldo guardado localmente y en Google Drive.';
              }
            } catch (driveError) {
              Logger.error('Fallo respaldo automatico en Google Drive', driveError);
              backupWarning = true;
              backupSummary = driveError.status === 401 || driveError.code === 'AUTH_REQUIRED'
                ? 'El respaldo local quedó guardado, pero la sesión de Google expiró y no se confirmó la subida.'
                : driveError.code === 'BACKUP_PERMISSION_REQUIRED'
                  ? 'El respaldo local quedó guardado, pero el usuario actual no tiene permiso para subir copias a Google Drive.'
                  : 'El respaldo local quedó guardado, pero no se confirmó la subida a Google Drive.';
            }
          } else {
            const reauthMessage = needsDriveReauth || isDriveConnected
              ? ' La sesión de Google requiere reconexión.'
              : '';
            backupSummary += reauthMessage;
          }
        } else {
          backupFailureCode = 'BACKUP_FILE_NOT_CONFIRMED';
          backupSummary = getCashCloseBackupFailureMessage({ code: backupFailureCode });
        }
      } catch (backupError) {
        if (backupError.name === 'AbortError') {
          backupWarning = true;
          backupSummary = 'El cierre se confirmó, pero el respaldo fue cancelado. Puedes generar otra copia desde Configuración > Respaldos sin repetir el corte.';
        } else {
          backupFailureCode = getBackupFailureCode(backupError);
          if (!['BACKUP_NOT_CONFIGURED', 'BACKUP_SESSION_LOCKED'].includes(backupFailureCode)) {
            Logger.error('Fallo respaldo automatico', backupError);
          }
          backupWarning = true;
          backupSummary = getCashCloseBackupFailureMessage(backupError);
        }
      }

      // The financial result has already been committed. Close the audit
      // form before presenting any backup recovery action.
      setIsAuditOpen(false);
      if (backupWarning && !settingsAccess.canAccessSection('backup')) {
        backupSummary += ' Pide a una persona con permiso de respaldos que revise la copia.';
      }
      showMessageModal(
        `${buildCashCloseSummary(result.summary)}\n\nRespaldo:\n${backupSummary}`,
        () => {},
        {
          type: backupWarning ? 'warning' : 'success',
          title: 'Corte guardado',
          confirmButtonText: 'Aceptar',
          showCancel: false,
          isDismissible: true,
          ...(backupWarning ? getBackupRecoveryAction(backupFailureCode) : {})
        }
      );

      await sincronizarEstadoCaja();
      notifyCashSessionAttentionRefresh();
    } finally {
      cashCloseInFlightRef.current = false;
      setBackupLoading(false);
    }
  };

  const handleBackup = async () => {
    if (isBackupLoading) return;
    setBackupLoading(true);

    try {
      const backupResult = await downloadBackupSmart();

      if (hasCreatedBackupFile(backupResult)) {
        showBackupPerformanceWarning(backupResult);
        const partial = backupResult.warnings?.includes(BACKUP_WARNING_PARTIAL_COVERAGE);
        showMessageModal(partial
          ? 'Respaldo creado con cobertura parcial. Revisa las operaciones pendientes antes de restaurarlo.'
          : 'Respaldo creado correctamente.', null, { type: partial ? 'warning' : 'success' });
        return;
      }

      if (backupResult?.reason === BACKUP_ABORT_REASON) {
        return;
      }

      throw new Error('BACKUP_FILE_NOT_CONFIRMED');
    } catch (e) {
      const code = getBackupFailureCode(e);
      if (!['BACKUP_NOT_CONFIGURED', 'BACKUP_SESSION_LOCKED'].includes(code)) Logger.error(e);
      showMessageModal(getBackupFailureDetail(code), () => {}, {
        type: 'warning',
        title: 'Respaldo no completado',
        confirmButtonText: 'Aceptar',
        showCancel: false,
        isDismissible: true,
        ...getBackupRecoveryAction(code)
      });
    } finally {
      setBackupLoading(false);
    }
  };

  // ============================================================
  // LOADING STATE
  // ============================================================
  if (isLoading) {
    return (
      <div className="ui-loading-state caja-loading" role="status" aria-live="polite">
        <div className="ui-spinner spinner-loader"></div>
        <p>Sincronizando caja inteligente...</p>
      </div>
    );
  }

  if (estadoCaja === 'error') {
    return (
      <div className="ui-error-state caja-loading" role="alert">
        {networkUnavailable ? (
          <CashNetworkRecoveryBanner onRetry={handleRetryVerification} isRetrying={isRetrying} />
        ) : (
          <>
            <p>{error || 'No se pudo cargar el estado de caja.'}</p>
            <button type="button" className="ui-button ui-button--primary btn btn-primary" onClick={sincronizarEstadoCaja}>
              Reintentar
            </button>
          </>
        )}
      </div>
    );
  }

  if (estadoCaja === 'financial_handoff_required' || estadoCaja === 'financial_blocked') {
    const handoffRequired = estadoCaja === 'financial_handoff_required';
    const stationMismatch = financialCode === 'CASH_SESSION_STATION_MISMATCH';
    const stationSession = aperturaPendiente?.stationOpenCashSession || null;
    return (
      <main className="ui-page caja-page" aria-label="Caja">
        {!networkUnavailable && (
          <header className="ui-page__header caja-page__header" aria-label="Estado de caja">
            <div className="ui-section__actions">
              <span className="ui-badge ui-badge--warning">
                {handoffRequired ? 'Caja pendiente de cierre' : 'Estado financiero bloqueado'}
              </span>
            </div>
          </header>
        )}
        <section className="ui-section caja-grid caja-grid--opening" role="main" aria-label="Resolución financiera">
          <CajaPostDowngradeReconciliationPanel />
          {networkUnavailable ? (
            <CashNetworkRecoveryBanner onRetry={handleRetryVerification} isRetrying={isRetrying} />
          ) : handoffRequired ? (
            <div className="ui-alert ui-alert--warning caja-handoff-card" role="alert">
              <div className="caja-handoff-card__heading">
                <LockKeyhole size={22} aria-hidden="true" />
                <div>
                  <strong>Caja pendiente de cierre</strong>
                  <p>Esta estación tiene una caja abierta de otro responsable. Debe cerrarse o revisarse antes de iniciar un nuevo turno.</p>
                </div>
              </div>
              <dl className="caja-handoff-card__summary">
                <div><dt>Estación</dt><dd>{cashSessionStationLabel(stationSession)}</dd></div>
                <div><dt>Caja abierta por</dt><dd>{cashSessionResponsibleLabel(stationSession)}</dd></div>
                <div><dt>Estado</dt><dd>Pendiente de cierre y conteo</dd></div>
              </dl>
              <p className="caja-handoff-card__guidance">El usuario que abrió la caja o un administrador debe completar el cierre y la conciliación antes de que otro usuario pueda iniciar un nuevo turno.</p>
            </div>
          ) : stationMismatch ? (
            <div className="ui-alert ui-alert--warning" role="alert">
              <strong>Inconsistencia de estación financiera</strong>
              <p>Se recibió una caja asociada a otra estación. Por seguridad, Caja permanece bloqueada hasta verificar la estación correcta.</p>
            </div>
          ) : (
            <div className="ui-alert ui-alert--warning" role="alert">
              <strong>No se puede verificar la estación financiera.</strong>
              <p>La caja permanece protegida. Conéctate o completa la recuperación administrativa antes de realizar operaciones de efectivo.</p>
            </div>
          )}
          {showBusinessCashSummary && (
            <CajaBusinessCashSummary
              adminOpenSessions={adminCashSessions}
              cajaActual={cajaActual}
              currentStationId={aperturaPendiente?.cashStationId || aperturaPendiente?.localStationKey}
              currentStationIdentityVerified={aperturaPendiente?.cashStationIdentityVerified}
              onReviewSession={(session) => setReviewCashSessionId(session.id)}
              isReadOnly={isCloudCashReadOnly}
              attentionSessionId={attentionSessionId}
              businessTimezone={businessTimezone}
            />
          )}
          <CajaLegacyCashTransition sessions={legacyAdminCashSessions} isReadOnly={isCloudCashReadOnly} onAdopt={handleAdoptLegacyCashSession} onReview={(session) => setReviewCashSessionId(session.id)} />
          <CajaHistoryList key={`${cashHistoryGeneration}:${isCloudCashReadOnly}`} historial={historialCajas} isCloudCash={isCloudCash} isReadOnly={isCloudCashReadOnly} readCashHistory={readCashHistory} businessTimezone={businessTimezone} />
          <FinancialDiagnosticsPanel enabled={Boolean(isCloudCash)} onFinancialIntentUpdated={handleFinancialIntentUpdated} />
          {showAdminAuditPanel && (
            <CajaStaffAuditPanel
              key={`staff-audit:${cashHistoryGeneration}:${isCloudCashReadOnly}`}
                businessTimezone={businessTimezone}
              adminCashSessions={adminCashSessions}
              listCashSessionsForAudit={listCashSessionsForAudit}
              isReadOnly={isCloudCashReadOnly}
              onReviewSession={(session) => setReviewCashSessionId(session.id)}
            />
          )}
          <CajaAdminCashAuditModal
            cashSessionId={reviewCashSessionId}
            onClose={handleAdminCashAuditClose}
            getCashSessionDetailForAudit={getCashSessionDetailForAudit}
            cerrarCajaAdministrativamente={cerrarCajaAdministrativamente}
            isReadOnly={isCloudCashReadOnly}
          />
        </section>
      </main>
    );
  }

  if (estadoCaja === 'needs_opening') {
    return (
      <main className="ui-page caja-page" aria-label="Caja">
        <header className="ui-page__header caja-page__header" aria-label="Estado de caja">
          <div className="ui-section__actions">
            <span className="ui-badge ui-badge--warning">Requiere apertura</span>
          </div>
        </header>
      <section className="ui-section caja-grid caja-grid--opening" role="main" aria-label="Apertura de Caja">
        <CajaPostDowngradeReconciliationPanel />
        {networkUnavailable && (
          <CashNetworkRecoveryBanner onRetry={handleRetryVerification} isRetrying={isRetrying} />
        )}
        <CajaOpeningPanel
          aperturaPendiente={aperturaPendiente}
          onOpen={abrirCaja}
          cashActor={cashActor}
          isCloudCash={isCloudCash}
          isReadOnly={isCloudCashReadOnly}
        />
        {showBusinessCashSummary && (
          <CajaBusinessCashSummary
            businessTimezone={businessTimezone}
            adminOpenSessions={adminCashSessions}
            cajaActual={cajaActual}
            currentStationId={aperturaPendiente?.cashStationId || aperturaPendiente?.localStationKey}
            currentStationIdentityVerified={aperturaPendiente?.cashStationIdentityVerified}
            onReviewSession={(session) => setReviewCashSessionId(session.id)}
            isReadOnly={isCloudCashReadOnly}
            attentionSessionId={attentionSessionId}
          />
        )}
        <CajaLegacyCashTransition sessions={legacyAdminCashSessions} isReadOnly={isCloudCashReadOnly} onAdopt={handleAdoptLegacyCashSession} onReview={(session) => setReviewCashSessionId(session.id)} />
        <CajaHistoryList key={`${cashHistoryGeneration}:${isCloudCashReadOnly}`} historial={historialCajas} isCloudCash={isCloudCash} isReadOnly={isCloudCashReadOnly} readCashHistory={readCashHistory} businessTimezone={businessTimezone} />
        <FinancialDiagnosticsPanel enabled={Boolean(isCloudCash)} onFinancialIntentUpdated={handleFinancialIntentUpdated} />
        {showAdminAuditPanel && (
          <CajaStaffAuditPanel
              key={`staff-audit:${cashHistoryGeneration}:${isCloudCashReadOnly}`}
            businessTimezone={businessTimezone}
            adminCashSessions={adminCashSessions}
            listCashSessionsForAudit={listCashSessionsForAudit}
            isReadOnly={isCloudCashReadOnly}
            onReviewSession={(session) => setReviewCashSessionId(session.id)}
          />
        )}
        <CajaAdminCashAuditModal
          cashSessionId={reviewCashSessionId}
          onClose={handleAdminCashAuditClose}
          getCashSessionDetailForAudit={getCashSessionDetailForAudit}
          cerrarCajaAdministrativamente={cerrarCajaAdministrativamente}
          isReadOnly={isCloudCashReadOnly}
        />
      </section>
      </main>
    );
  }

  // ============================================================
  // RENDER PRINCIPAL (progressive disclosure)
  return (
    <main className="ui-page caja-page" aria-label="Caja">
      {isCloudCashReadOnly && (
        <header className="ui-page__header caja-page__header" aria-label="Estado de caja">
          <div className="ui-section__actions">
            <span className="ui-badge ui-badge--warning">Solo consulta</span>
          </div>
        </header>
      )}
      <section className="ui-section caja-grid" role="main" aria-label="Gestion de Caja">
        <CajaPostDowngradeReconciliationPanel />
        {networkUnavailable && (
          <CashNetworkRecoveryBanner onRetry={handleRetryVerification} isRetrying={isRetrying} />
        )}
        {isCloudCashReadOnly && !networkUnavailable && (
          <div className="ui-alert ui-alert--warning caja-readonly-notice" role="alert">
            <strong>Caja en modo de solo consulta</strong>
            <p>Los movimientos, la apertura y el cierre están bloqueados hasta confirmar el estado financiero. Puedes consultar el saldo, los movimientos y el historial. Revisa Diagnóstico financiero y sigue solo las acciones que estén habilitadas.</p>
          </div>
        )}
        {cashMovementState === 'pending_receipt' && !cashEntryModal.isOpen && !cashExitModal.isOpen && !cashAdjustmentModal.isOpen && (
          <div className="ui-alert ui-alert--warning caja-cash-operation-pending" role="alert">
            <strong>Movimiento pendiente de verificación</strong>
            <p>{CASH_MOVEMENT_PENDING_MESSAGE}</p>
            <button type="button" className="ui-button ui-button--secondary" onClick={handleReviewPendingCashMovement}>
              Revisar diagnóstico financiero
            </button>
          </div>
        )}
        <CajaSectionTabs
          sections={cajaSections}
          activeSection={activeCajaSection}
          onChange={handleSectionChange}
        />

        <div
          id="caja-section-turno"
          role="tabpanel"
          aria-labelledby="caja-tab-turno"
          hidden={activeCajaSection !== 'turno'}
          className="caja-section-panel caja-section-panel--turno"
        >
          <div className="caja-turno-layout">
            <CajaLocalCashAgeNotice
              enabled={!isCloudCash}
              cajaActual={cajaActual}
              isReadOnly={isCloudCashReadOnly}
              onReview={handlePrimaryCashClose}
              attentionSessionId={attentionSessionId}
            />
            <CajaStatusCard
              businessTimezone={businessTimezone}
              cajaActual={cajaActual}
              totalesTurno={totalesTurno}
              excesoLiquidez={excesoLiquidez}
              porcentajeLiquidez={porcentajeLiquidez}
              lastSyncTime={lastSyncTime}
              lastActivity={lastActivity}
              CAJA_CONFIG={CAJA_CONFIG}
              isBackupLoading={isBackupLoading}
              isCloudCash={isCloudCash}
              isReadOnly={isCloudCashReadOnly}
              showReadOnlyStatus={false}
              cashActor={cashActor}
              onEditarFondoInicial={editInitialModal.open}
              onBackup={handleBackup}
              onReporte={descargarReporteCaja}
              onResumen={handleVerResumen}
              onImprimir={() => window.print()}
            />

            <CajaActionsCard
              cajaActual={cajaActual}
              isBackupLoading={isBackupLoading}
              isCloudCash={isCloudCash}
              isReadOnly={isCloudCashReadOnly}
              showReadOnlyNotice={false}
              isOperationLocked={cashMovementState !== 'idle'}
              cashActor={cashActor}
              readOnlyMessage={CLOUD_CASH_READ_ONLY_MESSAGE}
              onCorte={handlePrimaryCashClose}
              onEntrada={cashEntryModal.open}
              onSalida={cashExitModal.open}
              onAjuste={cashAdjustmentModal.open}
            />

            <CajaLegacyCashTransition
              sessions={legacyAdminCashSessions}
              isReadOnly={isCloudCashReadOnly}
              onAdopt={handleAdoptLegacyCashSession}
              onReview={(session) => setReviewCashSessionId(session.id)}
            />

            {isCloudCash && cashActor?.isStaff && (
              <FinancialDiagnosticsPanel enabled onFinancialIntentUpdated={handleFinancialIntentUpdated} />
            )}
          </div>
        </div>

        <div
          id="caja-section-movimientos"
          role="tabpanel"
          aria-labelledby="caja-tab-movimientos"
          hidden={activeCajaSection !== 'movimientos'}
          className="caja-section-panel caja-section-panel--list"
        >
          {visibleVisitedSections.has('movimientos') && (
            <CajaMovementsList movimientos={movimientosCaja} isCloudCash={isCloudCash} businessTimezone={businessTimezone} />
          )}
        </div>

        <div
          id="caja-section-historial"
          role="tabpanel"
          aria-labelledby="caja-tab-historial"
          hidden={activeCajaSection !== 'historial'}
          className="caja-section-panel caja-section-panel--list"
        >
          {visibleVisitedSections.has('historial') && (
            <CajaHistoryList key={`${cashHistoryGeneration}:${isCloudCashReadOnly}`} historial={historialCajas} isCloudCash={isCloudCash} isReadOnly={isCloudCashReadOnly} readCashHistory={readCashHistory} businessTimezone={businessTimezone} />
          )}
        </div>

        {showBusinessCashSummary && (
          <div
            id="caja-section-negocio"
            role="tabpanel"
            aria-labelledby="caja-tab-negocio"
            hidden={activeCajaSection !== 'negocio'}
            className="caja-section-panel caja-section-panel--business"
          >
            {visibleVisitedSections.has('negocio') && (
              <div className="caja-business-layout">
                <CajaBusinessCashSummary
                  businessTimezone={businessTimezone}
                  adminOpenSessions={adminCashSessions}
                  cajaActual={cajaActual}
                  onReviewSession={(session) => setReviewCashSessionId(session.id)}
                  isReadOnly={isCloudCashReadOnly}
                  attentionSessionId={attentionSessionId}
                />

                {showAdminAuditPanel && (
                  <details
                    className="caja-disclosure caja-audit-disclosure"
                    onToggle={(event) => {
                      if (event.currentTarget.open) setHasOpenedStaffAudit(true);
                    }}
                  >
                    <summary>Auditoría de cajas</summary>
                    {hasOpenedStaffAudit && (
                      <CajaStaffAuditPanel
                        key={`staff-audit:${cashHistoryGeneration}:${isCloudCashReadOnly}`}
                        businessTimezone={businessTimezone}
                        adminCashSessions={adminCashSessions}
                        listCashSessionsForAudit={listCashSessionsForAudit}
                        isReadOnly={isCloudCashReadOnly}
                        onReviewSession={(session) => setReviewCashSessionId(session.id)}
                      />
                    )}
                  </details>
                )}

                <FinancialDiagnosticsPanel enabled={Boolean(isCloudCash)} initiallyExpanded={false} onFinancialIntentUpdated={handleFinancialIntentUpdated} />
              </div>
            )}
          </div>
        )}

        <EditInitialModal
          show={editInitialModal.isOpen}
          onClose={editInitialModal.close}
          onSave={ajustarMontoInicial}
          currentAmount={cajaActual?.monto_inicial}
          isDisabled={cashMovementDisabled}
        />

        <CashEntryModal
          show={cashEntryModal.isOpen}
          onClose={cashEntryModal.close}
          onSubmit={handleEntradaSubmit}
          isDisabled={cashMovementDisabled}
          operationMessage={cashMovementMessage}
          operationMessageType={cashMovementMessageType}
          onReviewFinancialStatus={handleReviewPendingCashMovement}
        />

        <CashExitModal
          show={cashExitModal.isOpen}
          onClose={cashExitModal.close}
          onSubmit={handleSalidaSubmit}
          isDisabled={cashMovementDisabled}
          operationMessage={cashMovementMessage}
          operationMessageType={cashMovementMessageType}
          onReviewFinancialStatus={handleReviewPendingCashMovement}
        />

        <CashAdjustmentModal
          show={cashAdjustmentModal.isOpen}
          onClose={cashAdjustmentModal.close}
          onConfirm={handleAjusteSubmit}
          totalTeorico={totalTeorico}
          isDisabled={cashMovementDisabled}
          operationMessage={cashMovementMessage}
          operationMessageType={cashMovementMessageType}
          onReviewFinancialStatus={handleReviewPendingCashMovement}
        />

        <AuditModal
          show={isAuditOpen}
          onClose={() => !operationDisabled && setIsAuditOpen(false)}
          onConfirmAudit={handleAuditConfirm}
          caja={cajaActual}
          calcularTeorico={calcularTotalTeorico}
          isProcessing={isBackupLoading}
        />
        <CajaAdminCashAuditModal
          cashSessionId={reviewCashSessionId}
          onClose={handleAdminCashAuditClose}
          getCashSessionDetailForAudit={getCashSessionDetailForAudit}
          cerrarCajaAdministrativamente={cerrarCajaAdministrativamente}
          isReadOnly={isCloudCashReadOnly}
        />

        <ResumenEstadisticoModal
          show={showResumen}
          onClose={() => setShowResumen(false)}
          resumenData={resumenData}
          maxCashThreshold={CAJA_CONFIG?.MAX_CASH_THRESHOLD}
          isDisabled={isBackupLoading}
        />
      </section>
    </main>
  );
}
