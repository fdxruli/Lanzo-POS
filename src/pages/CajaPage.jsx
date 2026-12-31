import { operationalSurface, protectedSurface, recoverySurface } from '../pwa/bootSurface';
import { registerAdminUpdateBlocker } from '../pwa/adminUpdateSafety';
import { usePublishBotScreen } from '../hooks/useBotScreenContext';
// src/pages/CajaPage.jsx
import { lazy, Suspense, useState, useEffect, useMemo, useCallback, useRef, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Clock3, LockKeyhole } from 'lucide-react';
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
import LazyCashCloseReceiptDialog from '../components/caja/LazyCashCloseReceiptDialog';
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
import { getFinancialIntentByIdempotencyKey } from '../services/financial/financialIntentLedger';
import {
  getFinancialIntentDiagnostic,
  scanCashMovementPreflight
} from '../services/financial/financialIntentObservability';

// Componentes de secciones
import {
  CajaStatusCard,
  CajaActionsCard,
  CajaMovementsList,
  CajaHistoryList,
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

const LazyCajaBusinessCashSummary = lazy(() => import('../components/caja/sections/CajaBusinessCashSummary.jsx'));
const LazyCajaStaffAuditPanel = lazy(() => import('../components/caja/sections/CajaStaffAuditPanel.jsx'));
const BusinessCashSummaryBoundary = (props) => (
  <Suspense fallback={(
    <div className="caja-card business-cash-card" role="status" aria-live="polite" aria-busy="true">
      Cargando efectivo esperado del negocio…
    </div>
  )}>
    <LazyCajaBusinessCashSummary {...props} />
  </Suspense>
);

const CLOUD_CASH_READ_ONLY_MESSAGE = 'Caja cloud requiere conexión para proteger el dinero y evitar descuadres. Puedes consultar el último estado, pero no registrar movimientos.';
const CASH_SESSION_ATTENTION_REFRESH_EVENT = 'lanzo:cash-sync-updated';
const CASH_MOVEMENT_PENDING_MESSAGE = 'El resultado de esta operación no está confirmado. No la vuelvas a enviar; revisa su estado en Diagnóstico financiero antes de continuar.';
const CASH_MOVEMENT_SYNC_PENDING_MESSAGE = 'El movimiento se confirmó, pero la Caja todavía no se actualizó. No repitas la operación; revisa Diagnóstico financiero antes de continuar.';
const CASH_MOVEMENT_REFRESH_PENDING_MESSAGE = 'El movimiento fue confirmado, pero Caja no pudo verificar el saldo actualizado. Mantén esta pantalla abierta y vuelve a verificar antes de otro movimiento.';
const CASH_MOVEMENT_IDENTITY_PENDING_MESSAGE = 'Caja conserva el bloqueo porque todavía no pudo vincular esta operación con un intent verificable. Revisa Diagnóstico financiero; no repitas el movimiento.';
const CASH_MOVEMENT_RECOVERY_COMPLETE_MESSAGE = 'La recuperación financiera quedó confirmada y Caja verificó el saldo actualizado.';
const getCashPresentationRuntimeKey = (runtime) => JSON.stringify([
  runtime.generation,
  runtime.sessionId || null,
  runtime.actorType || null,
  runtime.actorId || null,
  runtime.actorKey || null,
  runtime.tenant?.opaqueId || null,
  runtime.tenant?.databaseName || null,
  runtime.tenant?.generation ?? null
]);

const CajaPageShell = ({ surface, status, statusTone = 'info', sectionLabel = 'Contenido de Caja', cashClosePresentation = null, children }) => (
  <main ref={surface} className="ui-page caja-page" aria-label="Caja">
    <h1 className="caja-page__title" tabIndex={-1}>Caja</h1>
    {status && (
      <header className="ui-page__header caja-page__header" aria-label="Estado de caja">
        <span className={`ui-badge ui-badge--${statusTone} caja-page__status`}>{status}</span>
      </header>
    )}
    <section className="ui-section caja-grid" aria-label={sectionLabel}>
      {cashClosePresentation}
      {children}
    </section>
  </main>
);

const OpenCashMovementViews = ({
  movimientos,
  isCloudCash,
  isReadOnly,
  readCashHistory,
  readClosedMovements,
  historyPreferenceScope,
  businessName,
  businessTimezone,
  isSectionActive
}) => {
  const [activeView, setActiveView] = useState('current');
  const [historyRequested, setHistoryRequested] = useState(false);
  const selectView = (view) => {
    if (view === 'closed') setHistoryRequested(true);
    setActiveView(view);
  };

  return (
    <>
      <div className="cash-history-controls" role="group" aria-label="Vista de movimientos">
        <button
          type="button"
          className={`ui-button ui-button--sm ${activeView === 'current' ? 'ui-button--secondary' : 'ui-button--ghost'}`}
          aria-pressed={activeView === 'current'}
          onClick={() => selectView('current')}
        >
          Turno actual
        </button>
        <button
          type="button"
          className={`ui-button ui-button--sm ${activeView === 'closed' ? 'ui-button--secondary' : 'ui-button--ghost'}`}
          aria-pressed={activeView === 'closed'}
          onClick={() => selectView('closed')}
        >
          Turnos cerrados
        </button>
      </div>
      <div hidden={activeView !== 'current'}>
        <CajaMovementsList movimientos={movimientos} isCloudCash={isCloudCash} businessTimezone={businessTimezone} />
      </div>
      {historyRequested && (
        <div hidden={activeView !== 'closed'}>
          <CajaHistoryList
            movementMode
            isActive={isSectionActive && activeView === 'closed'}
            readClosedMovements={readClosedMovements}
            isCloudCash={isCloudCash}
            isReadOnly={isReadOnly}
            readCashHistory={readCashHistory}
            historyPreferenceScope={historyPreferenceScope}
            businessName={businessName}
            businessTimezone={businessTimezone}
          />
        </div>
      )}
    </>
  );
};
const CASH_MOVEMENT_REJECTED_MESSAGE = 'El intent confirmó que el movimiento fue rechazado. Caja verificó el saldo actualizado y puedes continuar.';
const CASH_MOVEMENT_LOCKING_STATES = new Set([
  'checking_financial_intents',
  'submitting',
  'receipt_pending',
  'projection_pending',
  'view_refresh_pending',
  'diagnostic_unavailable'
]);
const CASH_MOVEMENT_PREFLIGHT_REJECTION_CODES = new Set([
  'CASH_SESSION_REQUIRED',
  'CLOUD_CASH_READ_ONLY',
  'CASH_MOVEMENT_TYPE_INVALID',
  'CASH_MOVEMENT_AMOUNT_INVALID',
  'CASH_MOVEMENT_CONCEPT_REQUIRED',
  'CASH_BALANCE_INSUFFICIENT',
  'CASH_ADJUSTMENT_AMOUNT_INVALID',
  'CASH_ADJUSTMENT_COMMENT_REQUIRED',
  'CASH_ADJUSTMENT_PREPARATION_FAILED'
]);
const activeCashMovementLocks = new Map();
const cashMovementRecoveryFlights = new Map();
const cashMovementLockSubscribers = new Set();
let cashMovementLockSequence = 0;

const createCashMovementLockAttemptId = () => `cash-lock-${Date.now()}-${++cashMovementLockSequence}`;

export const updateCashMovementLockForAttempt = (lockMap, scopeKey, lock, expectedAttemptId = undefined) => {
  const currentLock = lockMap.get(scopeKey) || null;
  if (expectedAttemptId !== undefined && (currentLock?.attemptId ?? null) !== expectedAttemptId) return false;
  if (lock) lockMap.set(scopeKey, lock);
  else lockMap.delete(scopeKey);
  return true;
};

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

const getCashMovementIdempotencyKey = (result) => [
  result?.financialIdempotencyKey,
  result?.idempotencyKey,
  result?.error?.financialIdempotencyKey,
  result?.error?.idempotencyKey,
  result?.response?.financialIdempotencyKey,
  result?.response?.idempotencyKey,
  result?.response?.error?.financialIdempotencyKey,
  result?.response?.error?.idempotencyKey,
  result?.response?.response?.financialIdempotencyKey,
  result?.response?.response?.idempotencyKey,
  result?.response?.response?.error?.financialIdempotencyKey,
  result?.response?.response?.error?.idempotencyKey
].find(Boolean) || null;

const cashMovementScopeKey = (actorHandle, cashSessionId) => JSON.stringify([
  actorHandle?.tenant?.opaqueId || null,
  actorHandle?.tenant?.databaseName || null,
  actorHandle?.tenant?.generation ?? null,
  actorHandle?.actorType || null,
  actorHandle?.actorKey || null,
  actorHandle?.actorId || null,
  cashSessionId || null
]);

const isCashMovementDiagnosticForScope = (diagnostic, { actorKey, actorType, cashSessionId } = {}) => (
  diagnostic?.operationType === 'cash.movement'
  && diagnostic?.originActorKey === actorKey
  && diagnostic?.originActorType === actorType
  && diagnostic?.cashSessionId === cashSessionId
);

const isResolvedCashMovementDiagnostic = (diagnostic) => {
  const status = String(diagnostic?.financialStatus || '').toUpperCase();
  const projectionStatus = String(diagnostic?.projectionStatus || '').toUpperCase();
  return status === 'ABORTED'
    || (status === 'COMPLETED' && ['APPLIED', 'NOT_REQUIRED'].includes(projectionStatus));
};

const cashMovementLockStateForDiagnostic = (diagnostic) => (
  String(diagnostic?.financialStatus || '').toUpperCase() === 'COMPLETED'
    ? 'projection_pending'
    : 'receipt_pending'
);

const isCashSessionStateVerified = (result, cashSessionId) => {
  const session = result?.cashSession || result?.cash_session || null;
  const status = String(result?.financialStatus || result?.financialState?.status || '').toUpperCase();
  return Boolean(
    result
    && result.success === true
    && result.stateKnown === true
    && !result.networkUnavailable
    && !result.readOnly
    && !['BLOCKED', 'HANDOFF_REQUIRED'].includes(status)
    && session?.id === cashSessionId
  );
};

const notifyCashSessionAttentionRefresh = () => {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(CASH_SESSION_ATTENTION_REFRESH_EVENT));
};

// Presentation only. The existing preflight and recovery locks own authorization.
const CashVerificationNotice = () => {
  const [delayed, setDelayed] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setDelayed(true), 5000);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="cash-verification" role="status">
      <span aria-hidden="true" />
      <div>
        <strong>{delayed ? 'La verificación de Caja continúa' : 'Verificación de Caja pendiente'}</strong>
        <p>{delayed ? 'Los movimientos y el corte siguen protegidos hasta confirmar el saldo.'
          : 'Estamos actualizando el saldo y las operaciones del turno.'}</p>
      </div>
    </div>
  );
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
  const heading = age.message || age.label;
  const durationLabel = age.durationLabel || age.label;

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
        <strong><Clock3 size={16} aria-hidden="true" />{heading}</strong>
        <span>{durationLabel}</span>
        {needsReview && <span>{age.detail}</span>}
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
  const cashHistoryGeneration = useSyncExternalStore(
    actorRuntimeController.subscribe,
    () => actorRuntimeController.getState().generation
  );
  const runtimeCashContext = actorRuntimeController.getState();
  const runtimeKey = getCashPresentationRuntimeKey(runtimeCashContext);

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
    cashHistoryPreferenceScope,
    adminCoverage,
    adminContextCurrent,
    adminCashSessions,
    legacyAdminCashSessions,
    legacyCashAdoptionRecoveries,
    readCashHistory,
    readClosedMovements,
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
  } = useCaja({ runtimeKey });

  const [legacyCashAdoptionContextKey, setLegacyCashAdoptionContextKey] = useState(null);
  const legacyCashAdoptionInFlightRef = useRef(null);

  // ============================================================
  // ESTADO GLOBAL (useAppStore)
  // ============================================================
  const isBackupLoading = useAppStore((state) => state.isBackupLoading);
  const businessName = useAppStore((state) => state.companyProfile?.name || null);
  const businessTimezone = useAppStore((state) => state.companyProfile?.timezone || null);
  const setBackupLoading = useAppStore((state) => state.setBackupLoading);
  const driveAuthValue = useAppStore((state) => state[['drive', 'Access', 'Token'].join('')]);
  const driveExpiryValue = useAppStore((state) => state[['drive', 'Token', 'ExpiresAt'].join('')]);
  const isDriveConnected = useAppStore((state) => state.isDriveConnected);
  const markDriveNeedsReauth = useAppStore((state) => state.markDriveNeedsReauth);

  // ============================================================
  // HOOKS PERSONALIZADOS
  // ============================================================
  const { lastActivity } = useRecentActivity();

  // ============================================================
  // ESTADOS DE UI - VISIBILIDAD DE MODALES
  // ============================================================
  const [isAuditOpen, setIsAuditOpen] = useState(false);
  const [cashClosePresentationState, setCashClosePresentationState] = useState(null);
  const cashCloseInFlightRef = useRef(false);
  const cashMovementInFlightRef = useRef(false);
  const cashMovementLockRef = useRef(null);
  const cashMovementFormRef = useRef(null);
  const cashMovementModalCloseRef = useRef(null);
  const currentCashMovementScopeKeyRef = useRef(null);
  const currentCashMovementPresentationGenerationRef = useRef(null);
  const currentCashPresentationContextRef = useRef(null);
  const previousCashPresentationContextRef = useRef(null);
  const adminCashCloseContextsRef = useRef(new Map());
  const cashMovementPageMountedRef = useRef(false);
  const [cashMovementState, setCashMovementState] = useState(() => (
    isCloudCash ? 'checking_financial_intents' : 'idle'
  ));
  const [cashMovementPresentation, setCashMovementPresentation] = useState(null);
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

  const cashClosePresentationScope = JSON.stringify([
    cashHistoryGeneration,
    isCloudCash ? 'cloud' : 'local',
    cashHistoryPreferenceScope || null,
    cashActor?.actorKey || null
  ]);
  const cashClosePresentationContextMatches = cashClosePresentationState?.scopeKey === cashClosePresentationScope
    && (!cajaActual?.id || cashClosePresentationState.sessionContextId === cajaActual.id)
    && (!cashClosePresentationState.context
      || cashClosePresentationState.context.runtimeKey === getCashPresentationRuntimeKey(runtimeCashContext));
  const cashClosePresentation = cashClosePresentationContextMatches
    ? (
      <LazyCashCloseReceiptDialog
        receiptInput={cashClosePresentationState.receiptInput}
        backup={cashClosePresentationState.backup}
        sync={cashClosePresentationState.sync}
        presentationMode={cashClosePresentationState.presentationMode}
        onRecoverBackup={cashClosePresentationState.backup?.canRecover
          ? () => {
            if (isCurrentConfirmedCashCloseContext(
              cashClosePresentationState.context,
              cashClosePresentationState.receiptInput?.confirmedSessionId
            )) navigate(LOCAL_BACKUP_ROUTE);
          }
          : null}
        onSync={() => handleRetryPostCloseSync(
          cashClosePresentationState?.receiptInput,
          cashClosePresentationState?.context
        )}
        onPresentationChange={(presentationMode) => {
          setCashClosePresentationState((current) => (
            current?.receiptInput === cashClosePresentationState.receiptInput
            && current.scopeKey === cashClosePresentationState.scopeKey
            && current.context === cashClosePresentationState.context
            && isCurrentConfirmedCashCloseContext(
              cashClosePresentationState.context,
              cashClosePresentationState.receiptInput?.confirmedSessionId
            )
              ? { ...current, presentationMode }
              : current
          ));
        }}
        onClose={() => {
          setCashClosePresentationState((current) => {
            if (current?.receiptInput !== cashClosePresentationState.receiptInput
              || current.scopeKey !== cashClosePresentationState.scopeKey
              || current.context !== cashClosePresentationState.context
              || !isCurrentConfirmedCashCloseContext(
                cashClosePresentationState.context,
                cashClosePresentationState.receiptInput?.confirmedSessionId
              )) return current;
            return { ...current, presentationMode: 'minimized' };
          });
        }}
      />
    )
    : null;

  useEffect(() => {
    const activeSessionId = cajaActual?.id || null;
    const currentContext = currentCashPresentationContextRef.current;
    const previousContext = previousCashPresentationContextRef.current;
    if (previousContext && !areCashPresentationContextsEqual(previousContext, currentContext)) {
      setIsAuditOpen(false);
      setReviewCashSessionId(null);
      adminCashCloseContextsRef.current.clear();
    }
    previousCashPresentationContextRef.current = currentContext;
    setCashClosePresentationState((current) => (
      current && (
        current.scopeKey !== cashClosePresentationScope
        || (activeSessionId && activeSessionId !== current.sessionContextId)
      ) ? null : current
    ));
  }, [
    cashClosePresentationScope,
    cajaActual?.id,
    isCloudCash,
    cashActor?.actorKey,
    cashHistoryPreferenceScope,
    runtimeCashContext.sessionId,
    runtimeCashContext.actorKey,
    runtimeCashContext.tenant?.opaqueId,
    runtimeCashContext.tenant?.databaseName,
    runtimeCashContext.tenant?.generation
  ]);

  // Hooks de modales para cada modal
  const editInitialModal = useModal();
  const cashEntryModal = useModal();
  const cashExitModal = useModal();
  const cashAdjustmentModal = useModal();
  cashMovementModalCloseRef.current = {
    manual_entry: cashEntryModal.close,
    manual_exit: cashExitModal.close,
    manual_adjustment: cashAdjustmentModal.close
  };

  // Estado para modal de resumen (no usa useModal porque tiene data asociada)
  const [showResumen, setShowResumen] = useState(false);
  const financialFormOpen = editInitialModal.isOpen || cashEntryModal.isOpen
    || cashExitModal.isOpen || cashAdjustmentModal.isOpen || isAuditOpen
    || (Boolean(reviewCashSessionId) && !isCloudCashReadOnly)
    || CASH_MOVEMENT_LOCKING_STATES.has(cashMovementState);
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
    const amount = resolveCashSessionAmounts(cajaActual, totalesTurno, { isCloudCash }).totalTeorico;
    return amount === null || amount === undefined || amount === '' ? null : Money.toNumber(amount);
  }, [cajaActual, totalesTurno, isCloudCash]);

  const cashMovementScope = useMemo(() => {
    if (!cajaActual?.id) return null;
    if (!isCloudCash) {
      return {
        key: JSON.stringify(['local', cashActor?.actorKey || null, cajaActual.id]),
        cashSessionId: cajaActual.id,
        actorHandle: null,
        actorKey: cashActor?.actorKey || null,
        isCloud: false
      };
    }
    try {
      if (actorRuntimeController.getState().generation !== cashHistoryGeneration) {
        throw new Error('CASH_MOVEMENT_ACTOR_GENERATION_STALE');
      }
      const actorHandle = actorRuntimeController.capture();
      if (cashActor?.actorKey && actorHandle.actorKey !== cashActor.actorKey) {
        throw new Error('CASH_MOVEMENT_ACTOR_SCOPE_MISMATCH');
      }
      return {
        key: cashMovementScopeKey(actorHandle, cajaActual.id),
        cashSessionId: cajaActual.id,
        actorHandle,
        actorKey: actorHandle.actorKey,
        actorType: actorHandle.actorType,
        actorId: actorHandle.actorId,
        isCloud: true
      };
    } catch (error) {
      return { key: null, cashSessionId: cajaActual.id, actorHandle: null, error, isCloud: true };
    }
  }, [cashActor?.actorKey, cashHistoryGeneration, cajaActual?.id, isCloudCash]);

  const currentCashPresentationContext = {
    generation: cashHistoryGeneration,
    runtimeKey: getCashPresentationRuntimeKey(runtimeCashContext),
    actorKey: cashActor?.actorKey || runtimeCashContext.actorKey || null,
    authority: isCloudCash ? 'cloud' : 'local',
    businessScope: cashHistoryPreferenceScope || null,
    cashSessionId: cajaActual?.id || null,
    movementScopeKey: cashMovementScope?.key || null
  };
  currentCashPresentationContext.contextKey = JSON.stringify([
    cashHistoryGeneration,
    currentCashPresentationContext.runtimeKey,
    currentCashPresentationContext.actorKey,
    currentCashPresentationContext.authority,
    currentCashPresentationContext.businessScope,
    currentCashPresentationContext.cashSessionId,
    currentCashPresentationContext.movementScopeKey
  ]);
  currentCashPresentationContextRef.current = currentCashPresentationContext;

  const captureCashPresentationContext = () => ({
    ...currentCashPresentationContextRef.current
  });
  const areCashPresentationContextsEqual = (left, right) => Boolean(left && right)
    && left.contextKey === right.contextKey;
  const isCurrentCashPresentationContext = (context) => {
    const runtime = actorRuntimeController.getState();
    const current = currentCashPresentationContextRef.current;
    return areCashPresentationContextsEqual(context, current)
      && context?.runtimeKey === getCashPresentationRuntimeKey(runtime);
  };
  const isCurrentConfirmedCashCloseContext = (context, confirmedSessionId) => {
    const runtime = actorRuntimeController.getState();
    const current = currentCashPresentationContextRef.current;
    if (!context
      || context.generation !== current?.generation
      || context.runtimeKey !== current?.runtimeKey
      || context.runtimeKey !== getCashPresentationRuntimeKey(runtime)
      || context.actorKey !== current?.actorKey
      || context.authority !== current?.authority
      || context.businessScope !== current?.businessScope) return false;

    const sourceSessionId = context.cashSessionId ? String(context.cashSessionId) : null;
    const resultSessionId = confirmedSessionId ? String(confirmedSessionId) : null;
    const activeSessionId = current.cashSessionId ? String(current.cashSessionId) : null;
    if (sourceSessionId && resultSessionId && sourceSessionId !== resultSessionId) return false;
    if (activeSessionId === sourceSessionId) return true;
    return Boolean(sourceSessionId && activeSessionId === null && resultSessionId === sourceSessionId);
  };
  const isLegacyCashAdoptionInFlight = legacyCashAdoptionContextKey === currentCashPresentationContext.contextKey;
  const handleCajaOpening = async (openingInput) => {
    const openingContext = captureCashPresentationContext();
    const result = await abrirCaja(openingInput);
    return isCurrentCashPresentationContext(openingContext) ? result : undefined;
  };

  const isCashMovementScopePending = Boolean(
    isCloudCash
    && cajaActual?.id
    && (!cashMovementScope?.key || currentCashMovementScopeKeyRef.current !== cashMovementScope.key)
  );
  const currentCashMovementLock = cashMovementScope?.key
    ? activeCashMovementLocks.get(cashMovementScope.key) || null
    : null;
  const cashMovementPageMessage = currentCashMovementLock?.message
    || (cashMovementPresentation?.scopeKey === (cashMovementScope?.key || null)
      && !cashMovementPresentation.operation
      ? cashMovementPresentation.message
      : '');
  const getCashMovementFormPresentation = (operation, formAttemptId) => {
    const current = cashMovementPresentation;
    if (!current
      || current.scopeKey !== (cashMovementScope?.key || null)
      || current.operation !== operation
      || current.formAttemptId !== formAttemptId
      || (current.presentationContext && !isCurrentCashPresentationContext(current.presentationContext))) return null;
    return current;
  };
  const isCashMovementLocked = CASH_MOVEMENT_LOCKING_STATES.has(cashMovementState) || isCashMovementScopePending;

  useEffect(() => {
    cashMovementPageMountedRef.current = true;
    const syncCashMovementLock = ({ scopeKey, lock, message, messageType, presentationOrigin = null }) => {
      const currentContext = currentCashPresentationContextRef.current;
      if (!cashMovementPageMountedRef.current
        || currentContext?.movementScopeKey !== scopeKey) return;
      cashMovementLockRef.current = lock || null;
      cashMovementInFlightRef.current = lock?.state === 'submitting';
      setCashMovementState(lock?.state || 'idle');
      const contextIsCurrent = currentContext.runtimeKey === getCashPresentationRuntimeKey(actorRuntimeController.getState());
      const text = !contextIsCurrent && !lock ? '' : message ?? lock?.message ?? '';
      const origin = presentationOrigin || lock || cashMovementFormRef.current;
      setCashMovementPresentation(text ? {
        scopeKey,
        operation: origin?.operation || null,
        formAttemptId: origin?.formAttemptId || null,
        presentationContext: origin?.presentationContext || currentContext,
        message: text,
        messageType: messageType ?? lock?.messageType ?? 'error'
      } : null);
    };
    cashMovementLockSubscribers.add(syncCashMovementLock);
    return () => {
      cashMovementPageMountedRef.current = false;
      cashMovementLockSubscribers.delete(syncCashMovementLock);
    };
  }, []);

  const updateCashMovementLock = useCallback((scopeKey, lock, message = undefined, messageType = undefined, expectedAttemptId = undefined, presentationOrigin = null) => {
    const nextLock = lock
      ? { ...lock, attemptId: lock.attemptId || createCashMovementLockAttemptId() }
      : null;
    if (!updateCashMovementLockForAttempt(activeCashMovementLocks, scopeKey, nextLock, expectedAttemptId)) return false;
    const update = { scopeKey, lock: nextLock, message, messageType, presentationOrigin };
    cashMovementLockSubscribers.forEach((subscriber) => {
      try {
        subscriber(update);
      } catch {
        // A detached Caja view must not interrupt the scoped lock update.
      }
    });
    return true;
  }, []);

  const closeCashMovementForm = (operation, modal, expectedFormAttemptId = undefined) => {
    const form = cashMovementFormRef.current;
    if (form?.operation !== operation
      || (expectedFormAttemptId !== undefined && form.formAttemptId !== expectedFormAttemptId)) return false;
    cashMovementFormRef.current = null;
    setCashMovementPresentation((current) => (
      current?.operation === operation && current.formAttemptId === form?.formAttemptId
        ? null
        : current
    ));
    modal.close();
    return true;
  };

  const consumeCashMovementFormForLock = useCallback((lock) => {
    if (!cashMovementPageMountedRef.current
      || !lock?.formAttemptId
      || currentCashMovementScopeKeyRef.current !== lock.scopeKey) return false;
    const form = cashMovementFormRef.current;
    if (!form
      || form.formAttemptId !== lock.formAttemptId
      || form.scopeKey !== lock.scopeKey
      || form.operation !== lock.operation) return false;

    const closeModal = cashMovementModalCloseRef.current?.[lock.operation];
    if (typeof closeModal !== 'function') return false;
    closeModal();
    cashMovementFormRef.current = null;
    return true;
  }, []);

  useEffect(() => {
    const nextScopeKey = cashMovementScope?.key || null;
    const actorGenerationChanged = currentCashMovementPresentationGenerationRef.current !== cashHistoryGeneration;
    if (currentCashMovementScopeKeyRef.current !== nextScopeKey || actorGenerationChanged) {
      const previousForm = cashMovementFormRef.current;
      cashMovementFormRef.current = null;
      if (previousForm?.operation) {
        cashMovementModalCloseRef.current?.[previousForm.operation]?.();
      }
      setCashMovementPresentation(null);
    }
    currentCashMovementPresentationGenerationRef.current = cashHistoryGeneration;

    if (!cashMovementScope) {
      currentCashMovementScopeKeyRef.current = null;
      cashMovementLockRef.current = null;
      cashMovementInFlightRef.current = false;
      setCashMovementState('idle');
      setCashMovementPresentation(null);
      return undefined;
    }

    const scope = cashMovementScope;
    if (!scope.key) {
      currentCashMovementScopeKeyRef.current = null;
      cashMovementLockRef.current = null;
      cashMovementInFlightRef.current = false;
      if (isCloudCashReadOnly || networkUnavailable || stateKnown === false) {
        setCashMovementState('idle');
        setCashMovementPresentation(null);
        return undefined;
      }
      setCashMovementState('diagnostic_unavailable');
      setCashMovementPresentation({
        scopeKey: null,
        operation: null,
        formAttemptId: null,
        message: CASH_MOVEMENT_IDENTITY_PENDING_MESSAGE,
        messageType: 'pending'
      });
      return undefined;
    }

    currentCashMovementScopeKeyRef.current = scope.key;
    const existingLock = activeCashMovementLocks.get(scope.key) || null;
    if (existingLock) {
      const restoredLock = {
        ...existingLock,
        attemptId: existingLock.attemptId || createCashMovementLockAttemptId()
      };
      updateCashMovementLock(scope.key, restoredLock, undefined, undefined, existingLock.attemptId ?? null);
      return undefined;
    } else if (!scope.isCloud) {
      updateCashMovementLock(scope.key, null, undefined, undefined, null);
      return undefined;
    } else {
      cashMovementLockRef.current = null;
      cashMovementInFlightRef.current = false;
      setCashMovementState('checking_financial_intents');
      setCashMovementPresentation(null);
    }

    let current = true;
    const scanAttemptId = createCashMovementLockAttemptId();
    const scan = async () => {
      try {
        const result = await scanCashMovementPreflight({ cashSessionId: scope.cashSessionId, actorHandle: scope.actorHandle });
        scope.actorHandle.assertCurrent();
        if (!current || currentCashMovementScopeKeyRef.current !== scope.key) return;
        if (activeCashMovementLocks.has(scope.key)) return;
        if (!result?.complete || !Array.isArray(result.blocking)) throw new Error('FINANCIAL_DIAGNOSTICS_INVALID_RESULT');
        const blocking = result.blocking;
        if (blocking.length) {
          const state = blocking.some((diagnostic) => cashMovementLockStateForDiagnostic(diagnostic) === 'projection_pending')
            ? 'projection_pending'
            : 'receipt_pending';
          const message = state === 'projection_pending'
            ? CASH_MOVEMENT_SYNC_PENDING_MESSAGE
            : CASH_MOVEMENT_PENDING_MESSAGE;
          const lock = {
            attemptId: scanAttemptId,
            scopeKey: scope.key,
            cashSessionId: scope.cashSessionId,
            actorKey: scope.actorKey,
            actorType: scope.actorType,
            actorId: scope.actorId,
            intentIds: blocking.map((diagnostic) => diagnostic.intentId).filter(Boolean),
            idempotencyKey: null,
            financialResolved: false,
            preflight: true,
            state,
            message,
            messageType: 'pending'
          };
          updateCashMovementLock(scope.key, lock, undefined, undefined, null);
        } else if (result.ambiguous || result.moreBlocking) {
          updateCashMovementLock(scope.key, {
            attemptId: scanAttemptId,
            scopeKey: scope.key,
            cashSessionId: scope.cashSessionId,
            actorKey: scope.actorKey,
            actorType: scope.actorType,
            actorId: scope.actorId,
            intentIds: [],
            idempotencyKey: null,
            financialResolved: false,
            preflight: true,
            state: 'diagnostic_unavailable',
            message: CASH_MOVEMENT_IDENTITY_PENDING_MESSAGE,
            messageType: 'pending',
            diagnosticErrorCode: 'FINANCIAL_DIAGNOSTICS_LIMIT_REACHED'
          }, undefined, undefined, null);
        } else {
          if (isCloudCashReadOnly || networkUnavailable || stateKnown === false) {
            updateCashMovementLock(scope.key, null, undefined, undefined, null);
            return;
          }
          try {
            const cashState = await sincronizarEstadoCaja({ force: true });
            scope.actorHandle.assertCurrent();
            if (!current || currentCashMovementScopeKeyRef.current !== scope.key) return;
            if (activeCashMovementLocks.has(scope.key)) return;
            if (isCashSessionStateVerified(cashState, scope.cashSessionId)) {
              updateCashMovementLock(scope.key, null, undefined, undefined, null);
            } else {
              updateCashMovementLock(scope.key, {
                attemptId: scanAttemptId,
                scopeKey: scope.key,
                cashSessionId: scope.cashSessionId,
                actorKey: scope.actorKey,
                actorType: scope.actorType,
                actorId: scope.actorId,
                intentIds: [],
                idempotencyKey: null,
                financialResolved: true,
                preflight: false,
                state: 'view_refresh_pending',
                message: CASH_MOVEMENT_REFRESH_PENDING_MESSAGE,
                messageType: 'refresh',
                diagnosticErrorCode: cashState?.financialCode || cashState?.code || 'CASH_STATE_UNVERIFIED'
              }, undefined, undefined, null);
            }
          } catch (error) {
            if (!current || currentCashMovementScopeKeyRef.current !== scope.key) return;
            if (activeCashMovementLocks.has(scope.key)) return;
            updateCashMovementLock(scope.key, {
              attemptId: scanAttemptId,
              scopeKey: scope.key,
              cashSessionId: scope.cashSessionId,
              actorKey: scope.actorKey,
              actorType: scope.actorType,
              actorId: scope.actorId,
              intentIds: [],
              idempotencyKey: null,
              financialResolved: true,
              preflight: false,
              state: 'view_refresh_pending',
              message: CASH_MOVEMENT_REFRESH_PENDING_MESSAGE,
              messageType: 'refresh',
              diagnosticErrorCode: error?.code || 'CASH_SYNC_FAILED'
            }, undefined, undefined, null);
          }
        }
      } catch (error) {
        if (!current || currentCashMovementScopeKeyRef.current !== scope.key) return;
        const lock = {
          attemptId: scanAttemptId,
          scopeKey: scope.key,
          cashSessionId: scope.cashSessionId,
          actorKey: scope.actorKey,
          actorType: scope.actorType,
          actorId: scope.actorId,
          intentIds: [],
          idempotencyKey: null,
          financialResolved: false,
          preflight: true,
          state: 'diagnostic_unavailable',
          message: CASH_MOVEMENT_IDENTITY_PENDING_MESSAGE,
          messageType: 'pending',
          diagnosticErrorCode: error?.code || 'FINANCIAL_DIAGNOSTICS_UNAVAILABLE'
        };
        updateCashMovementLock(scope.key, lock, undefined, undefined, null);
      }
    };
    void scan();
    return () => { current = false; };
  }, [
    cashMovementScope,
    cashHistoryGeneration,
    isCloudCashReadOnly,
    networkUnavailable,
    stateKnown,
    sincronizarEstadoCaja,
    updateCashMovementLock
  ]);

  const refreshCashMovementLock = useCallback(() => {
    const scope = cashMovementScope;
    if (!scope?.key || currentCashMovementScopeKeyRef.current !== scope.key) return Promise.resolve(false);
    let lock = activeCashMovementLocks.get(scope.key) || null;
    if (!lock) {
      if (!CASH_MOVEMENT_LOCKING_STATES.has(cashMovementState)) return Promise.resolve(false);
      lock = {
        attemptId: createCashMovementLockAttemptId(),
        scopeKey: scope.key,
        cashSessionId: scope.cashSessionId,
        actorKey: scope.actorKey,
        actorType: scope.actorType || null,
        actorId: scope.actorId || null,
        intentIds: [],
        idempotencyKey: null,
        financialResolved: false,
        preflight: true,
        state: 'diagnostic_unavailable',
        message: CASH_MOVEMENT_IDENTITY_PENDING_MESSAGE,
        messageType: 'pending'
      };
      if (!updateCashMovementLock(scope.key, lock, undefined, undefined, null)) return Promise.resolve(false);
    } else if (!lock.attemptId) {
      const previousAttemptId = lock.attemptId ?? null;
      lock = { ...lock, attemptId: createCashMovementLockAttemptId() };
      if (!updateCashMovementLock(scope.key, lock, undefined, undefined, previousAttemptId)) return Promise.resolve(false);
    }

    const attemptId = lock.attemptId;
    const getCurrentLock = () => {
      const current = activeCashMovementLocks.get(scope.key) || null;
      return current?.attemptId === attemptId ? current : null;
    };
    if (!getCurrentLock()) return Promise.resolve(false);
    if (lock.state === 'submitting') return Promise.resolve(false);

    const flightKey = JSON.stringify([scope.key, attemptId]);
    const existingFlight = cashMovementRecoveryFlights.get(flightKey);
    if (existingFlight) return existingFlight;

    const isCurrentScope = () => currentCashMovementScopeKeyRef.current === scope.key;
    const isCurrentAttempt = () => Boolean(getCurrentLock());
    const updateCurrentLock = (nextLock, message = undefined, messageType = undefined) => (
      updateCashMovementLock(scope.key, nextLock, message, messageType, attemptId)
    );
    const updateAsUnavailable = (error = null) => {
      const currentLock = getCurrentLock();
      if (!currentLock || currentLock.state === 'submitting') return false;
      const preserveKnownFinancialState = !currentLock.financialResolved
        && Array.isArray(currentLock.intentIds)
        && currentLock.intentIds.length > 0
        && ['receipt_pending', 'projection_pending'].includes(currentLock.state);
      const nextLock = {
        ...currentLock,
        state: currentLock.financialResolved
          ? 'view_refresh_pending'
          : preserveKnownFinancialState ? currentLock.state : 'diagnostic_unavailable',
        message: currentLock.financialResolved
          ? CASH_MOVEMENT_REFRESH_PENDING_MESSAGE
          : preserveKnownFinancialState
            ? currentLock.message
            : CASH_MOVEMENT_IDENTITY_PENDING_MESSAGE,
        messageType: currentLock.financialResolved ? 'refresh' : 'pending',
        diagnosticErrorCode: error?.code || currentLock.diagnosticErrorCode || null
      };
      return updateCurrentLock(nextLock);
    };

    const refreshCashStateAndRelease = async () => {
      const currentLock = getCurrentLock();
      if (!currentLock || currentLock.state === 'submitting') return false;
      scope.actorHandle?.assertCurrent();
      const nextLock = {
        ...currentLock,
        financialResolved: true,
        state: 'view_refresh_pending',
        message: CASH_MOVEMENT_REFRESH_PENDING_MESSAGE,
        messageType: 'refresh'
      };
      if (!updateCurrentLock(nextLock)) return false;
      const result = await sincronizarEstadoCaja({ force: true });
      scope.actorHandle?.assertCurrent();
      if (!isCurrentScope() || !isCurrentAttempt()) return false;
      const latestLock = getCurrentLock();
      if (!latestLock || latestLock.state === 'submitting') return false;
      if (!isCashSessionStateVerified(result, scope.cashSessionId)) {
        return updateAsUnavailable(result?.error || null);
      }

      const releasedState = latestLock.releaseStateAfterRefresh || 'recovery_completed';
      const releasedMessage = latestLock.releaseMessageAfterRefresh
        || (releasedState === 'definitive_rejection' ? CASH_MOVEMENT_REJECTED_MESSAGE : CASH_MOVEMENT_RECOVERY_COMPLETE_MESSAGE);
      if (!updateCashMovementLock(
        scope.key,
        null,
        releasedMessage,
        releasedState === 'recovery_completed' ? 'success' : 'error',
        attemptId,
        latestLock
      )) return false;
      if (releasedState === 'recovery_completed') consumeCashMovementFormForLock(latestLock);
      if (cashMovementPageMountedRef.current && currentCashMovementScopeKeyRef.current === scope.key) {
        setCashMovementState(releasedState);
      }
      return true;
    };

    const performRefresh = async () => {
      const handle = scope.actorHandle;
      try {
        let currentLock = getCurrentLock();
        if (!currentLock || currentLock.state === 'submitting') return false;
        if (currentLock.financialResolved) return await refreshCashStateAndRelease();
        if (!scope.isCloud || !handle) return updateAsUnavailable(scope.error || null);
        handle.assertCurrent();

        let diagnostics = [];
        if (currentLock.preflight) {
          const preflight = await scanCashMovementPreflight({ cashSessionId: scope.cashSessionId, actorHandle: handle });
          handle.assertCurrent();
          if (!isCurrentScope() || !isCurrentAttempt()) return false;
          currentLock = getCurrentLock();
          if (!currentLock || currentLock.state === 'submitting') return false;
          if (!preflight?.complete || !Array.isArray(preflight.blocking)) return updateAsUnavailable();
          diagnostics = preflight.blocking;
          if (preflight.ambiguous || preflight.moreBlocking || diagnostics.length) {
            if (diagnostics.length) {
              const state = diagnostics.some((diagnostic) => cashMovementLockStateForDiagnostic(diagnostic) === 'projection_pending')
                ? 'projection_pending'
                : 'receipt_pending';
              updateCurrentLock({
                ...currentLock,
                intentIds: diagnostics.map((diagnostic) => diagnostic.intentId).filter(Boolean),
                financialResolved: false,
                state,
                message: state === 'projection_pending'
                  ? CASH_MOVEMENT_SYNC_PENDING_MESSAGE
                  : CASH_MOVEMENT_PENDING_MESSAGE,
                messageType: 'pending'
              });
            } else {
              updateAsUnavailable(new Error('FINANCIAL_DIAGNOSTICS_LIMIT_REACHED'));
            }
            return false;
          }
          currentLock = { ...currentLock, preflight: false };
          if (!updateCurrentLock(currentLock)) return false;
        } else if (Array.isArray(currentLock.intentIds) && currentLock.intentIds.length) {
          diagnostics = await Promise.all(currentLock.intentIds.map((intentId) => (
            getFinancialIntentDiagnostic({ intentId, actorHandle: handle })
          )));
          handle.assertCurrent();
          if (!isCurrentScope() || !isCurrentAttempt()) return false;
        } else if (currentLock.idempotencyKey) {
          const intent = await getFinancialIntentByIdempotencyKey({
            idempotencyKey: currentLock.idempotencyKey,
            actorHandle: handle
          });
          handle.assertCurrent();
          if (!isCurrentScope() || !isCurrentAttempt()) return false;
          currentLock = getCurrentLock();
          if (!currentLock || currentLock.state === 'submitting') return false;
          if (!intent) return updateAsUnavailable();
          if (intent.operationType !== 'cash.movement'
            || intent.cashSessionId !== currentLock.cashSessionId
            || intent.originActorKey !== handle.actorKey
            || intent.originActorType !== handle.actorType
            || intent.originActorId !== handle.actorId
            || intent.originTenantOpaqueId !== handle.tenant?.opaqueId
            || intent.originTenantDatabaseName !== handle.tenant?.databaseName
            || intent.originTenantGeneration !== handle.tenant?.generation) {
            return updateAsUnavailable();
          }
          const diagnostic = await getFinancialIntentDiagnostic({ intentId: intent.id, actorHandle: handle });
          handle.assertCurrent();
          if (!isCurrentScope() || !isCurrentAttempt()) return false;
          diagnostics = [diagnostic];
        } else {
          return updateAsUnavailable();
        }

        handle.assertCurrent();
        if (!isCurrentScope() || !isCurrentAttempt()) return false;
        currentLock = getCurrentLock();
        if (!currentLock || currentLock.state === 'submitting') return false;
        if (diagnostics.some((diagnostic) => !diagnostic
          || !isCashMovementDiagnosticForScope(diagnostic, {
            actorKey: scope.actorKey,
            actorType: scope.actorType,
            cashSessionId: scope.cashSessionId
          }))) {
          return updateAsUnavailable();
        }
        const unresolved = diagnostics.filter((diagnostic) => !isResolvedCashMovementDiagnostic(diagnostic));
        if (unresolved.length) {
          const state = unresolved.some((diagnostic) => cashMovementLockStateForDiagnostic(diagnostic) === 'projection_pending')
            ? 'projection_pending'
            : 'receipt_pending';
          updateCurrentLock({
            ...currentLock,
            intentIds: unresolved.map((diagnostic) => diagnostic.intentId).filter(Boolean),
            state,
            financialResolved: false,
            message: state === 'projection_pending'
              ? CASH_MOVEMENT_SYNC_PENDING_MESSAGE
              : CASH_MOVEMENT_PENDING_MESSAGE,
            messageType: 'pending'
          });
          return false;
        }

        const allAborted = diagnostics.length > 0
          && diagnostics.every((diagnostic) => String(diagnostic.financialStatus || '').toUpperCase() === 'ABORTED');
        const resolvedLock = {
          ...currentLock,
          intentIds: [],
          financialResolved: true,
          releaseStateAfterRefresh: allAborted ? 'definitive_rejection' : null,
          releaseMessageAfterRefresh: allAborted ? CASH_MOVEMENT_REJECTED_MESSAGE : null,
          state: 'view_refresh_pending',
          message: CASH_MOVEMENT_REFRESH_PENDING_MESSAGE,
          messageType: 'refresh'
        };
        if (!updateCurrentLock(resolvedLock)) return false;
        return await refreshCashStateAndRelease();
      } catch (error) {
        if (handle) {
          try {
            handle.assertCurrent();
          } catch {
            return false;
          }
        }
        if (!isCurrentScope() || !isCurrentAttempt()) return false;
        return updateAsUnavailable(error);
      }
    };

    const flight = performRefresh().finally(() => {
      if (cashMovementRecoveryFlights.get(flightKey) === flight) {
        cashMovementRecoveryFlights.delete(flightKey);
      }
    });
    cashMovementRecoveryFlights.set(flightKey, flight);
    return flight;
  }, [cashMovementScope, cashMovementState, sincronizarEstadoCaja, updateCashMovementLock, consumeCashMovementFormForLock]);

  useEffect(() => {
    if (!['receipt_pending', 'projection_pending', 'view_refresh_pending', 'diagnostic_unavailable'].includes(cashMovementState)) return undefined;
    const timer = window.setInterval(() => { void refreshCashMovementLock(); }, 5000);
    return () => window.clearInterval(timer);
  }, [cashMovementState, refreshCashMovementLock]);

  const handleRetryVerification = useCallback(
    () => (reintentarVerificacion
      ? reintentarVerificacion()
      : sincronizarEstadoCaja({ force: true })),
    [reintentarVerificacion, sincronizarEstadoCaja]
  );
  const operationDisabled = isBackupLoading || isCloudCashReadOnly || networkUnavailable || stateKnown === false;
  const cashMovementDisabled = operationDisabled || isCashMovementLocked;
  const beginCashMovementForm = useCallback((operation, modal) => {
    if (cashMovementDisabled || cashMovementInFlightRef.current || financialFormOpen) return false;
    if (cashMovementFormRef.current) return false;
    const presentationContext = { ...currentCashPresentationContextRef.current };
    if (!presentationContext.cashSessionId || !presentationContext.movementScopeKey) return false;
    setCashMovementPresentation(null);
    cashMovementFormRef.current = {
      operation,
      formAttemptId: createCashMovementLockAttemptId(),
      scopeKey: presentationContext.movementScopeKey,
      presentationContext
    };
    modal.open();
    return true;
  }, [cashMovementDisabled, financialFormOpen]);
  const adminAuthorized = isCloudCash && adminContextCurrent
    && runtimeCashContext.status === 'granted' && runtimeCashContext.actorType === 'admin'
    && cashActor?.isStaff === false && Boolean(cashActor.actorKey)
    && runtimeCashContext.actorKey === cashActor.actorKey;
  const showAdminAuditPanel = Boolean(adminAuthorized && listCashSessionsForAudit);
  const checkingCash = isCloudCash && !operationDisabled
    && (cashMovementState === 'checking_financial_intents'
      || (isCashMovementScopePending && cashMovementState === 'idle'));
  const balancePending = cashMovementDisabled || estadoCaja !== 'open' || !cajaActual || totalTeorico === null;
  const businessCoverage = adminCoverage && !cashMovementDisabled
    && (estadoCaja !== 'open' || Boolean(cajaActual?.id));
  const canUseOwnerClose = !isCloudCash || isCashSessionOwnedByActor(cajaActual, cashActor);
  const showBusinessCashSummary = adminAuthorized && canShowBusinessCashSummary({
    isCloudCash,
    isReadOnly: isCloudCashReadOnly,
    cashActor,
    adminOpenSessions: adminCashSessions
  });
  const showStandaloneStaffAudit = estadoCaja === 'needs_opening'
    && showAdminAuditPanel
    && !showBusinessCashSummary;
  const staffAuditPanel = showAdminAuditPanel ? (
    <Suspense fallback={<div className="ui-loading-state" role="status">Cargando auditoría de Caja…</div>}>
      <LazyCajaStaffAuditPanel
        key={JSON.stringify([currentCashPresentationContext.contextKey, isCloudCashReadOnly])}
        businessName={businessName}
        isCloudCash={isCloudCash}
        initialStatus={showBusinessCashSummary ? 'closed' : 'open'}
        businessTimezone={businessTimezone}
        adminCashSessions={adminCashSessions}
        adminCashSessionsSource={isCloudCashReadOnly ? 'cached' : 'cloud'}
        auditContextKey={cashHistoryPreferenceScope || cashActor?.actorKey || 'cloud-audit'}
        listCashSessionsForAudit={listCashSessionsForAudit}
        isReadOnly={isCloudCashReadOnly}
        onReviewSession={(session) => setReviewCashSessionId(session.id)}
      />
    </Suspense>
  ) : null;
  const cajaSections = [
    { id: 'turno', label: 'Turno' },
    ...(estadoCaja === 'needs_opening' || (estadoCaja === 'open' && cajaActual) ? [{ id: 'movimientos', label: 'Movimientos' }] : []),
    { id: 'historial', label: 'Historial' },
    ...(showBusinessCashSummary ? [{ id: 'negocio', label: 'Negocio' }] : []),
    ...(showStandaloneStaffAudit ? [{ id: 'auditoria', label: 'Auditoría' }] : [])
  ];
  const openMovementViewContextKey = JSON.stringify([
    currentCashPresentationContext.contextKey,
    cashActor?.isStaff === true,
    aperturaPendiente?.cashStationId || cajaActual?.cashStationId || cajaActual?.cash_station_id || null,
    aperturaPendiente?.localStationKey || cajaActual?.localStationKey || cajaActual?.local_station_key || null,
    isCloudCashReadOnly,
    financialCode || null
  ]);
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

  const cashEntryFormAttemptId = cashMovementFormRef.current?.operation === 'manual_entry'
    ? cashMovementFormRef.current.formAttemptId
    : null;
  const cashExitFormAttemptId = cashMovementFormRef.current?.operation === 'manual_exit'
    ? cashMovementFormRef.current.formAttemptId
    : null;
  const cashAdjustmentFormAttemptId = cashMovementFormRef.current?.operation === 'manual_adjustment'
    ? cashMovementFormRef.current.formAttemptId
    : null;
  const closeCashEntryForm = () => closeCashMovementForm('manual_entry', cashEntryModal, cashEntryFormAttemptId);
  const closeCashExitForm = () => closeCashMovementForm('manual_exit', cashExitModal, cashExitFormAttemptId);
  const closeCashAdjustmentForm = () => closeCashMovementForm('manual_adjustment', cashAdjustmentModal, cashAdjustmentFormAttemptId);

  const handleReviewPendingCashMovement = () => {
    closeCashMovementForm('manual_entry', cashEntryModal);
    closeCashMovementForm('manual_exit', cashExitModal);
    closeCashMovementForm('manual_adjustment', cashAdjustmentModal);
    handleSectionChange(showBusinessCashSummary ? 'negocio' : 'turno');
  };

  const handleFinancialIntentUpdated = useCallback(() => {
    void refreshCashMovementLock();
  }, [refreshCashMovementLock]);

  const handleFinancialDiagnosticsRefreshed = useCallback(() => {
    void refreshCashMovementLock();
  }, [refreshCashMovementLock]);

  const handleRetryCashMovementVerification = useCallback(() => (
    refreshCashMovementLock()
  ), [refreshCashMovementLock]);

  const handleAdoptLegacyCashSession = async (session) => {
    const adoptionContext = captureCashPresentationContext();
    if (!session || isCloudCashReadOnly || !isCurrentCashPresentationContext(adoptionContext)) return;
    if (legacyCashAdoptionInFlightRef.current?.contextKey === adoptionContext.contextKey) return;
    const adoptionAttempt = { contextKey: adoptionContext.contextKey };
    const pending = legacyCashAdoptionRecoveries.find((item) => String(item.cashSessionId) === String(session.id));
    legacyCashAdoptionInFlightRef.current = adoptionAttempt;
    setLegacyCashAdoptionContextKey(adoptionContext.contextKey);
    try {
      if (!pending) {
        const confirmed = await showConfirmModal(
          buildLegacyCashAdoptionConfirmation(session),
          { title: 'Continuar caja anterior', confirmButtonText: 'Continuar esta caja', cancelButtonText: 'Cancelar' }
        );
        if (!isCurrentCashPresentationContext(adoptionContext) || !confirmed) return;
      }
      const result = await adoptarCajaLegacy(session.id, pending ? null : (session.server_version || null));
      if (!isCurrentCashPresentationContext(adoptionContext) || result?.contextStale) return;
      if (result?.success) {
        showMessageModal('La caja fue vinculada a tu identidad. Las demás cajas anteriores siguen pendientes de revisión.', null, { type: 'success' });
      } else if (result?.remoteOutcome === 'confirmed' && result?.projectionPending) {
        showMessageModal(result.message || 'Cloud confirmó la transición y Caja conservó el recibo durable para recuperar la proyección.', null, { type: 'warning' });
      } else if (result?.remoteOutcome === 'uncertain') {
        showMessageModal(result.message || 'El resultado sigue pendiente. Caja conservó la misma clave y bloqueó una adopción nueva; verifica el resultado pendiente.', null, { type: 'warning' });
      } else {
        showMessageModal(result?.message || 'No se pudo continuar la caja anterior.', null, { type: 'error' });
      }
    } finally {
      if (legacyCashAdoptionInFlightRef.current === adoptionAttempt) {
        legacyCashAdoptionInFlightRef.current = null;
        setLegacyCashAdoptionContextKey((current) => (
          current === adoptionContext.contextKey ? null : current
        ));
      }
    }
  };

  const handlePrimaryCashClose = () => {
    if (cashMovementInFlightRef.current || isCashMovementLocked || cashCloseInFlightRef.current || operationDisabled) return;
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

  const closeAdminCashSessionForPresentation = async (request) => {
    const closeContext = captureCashPresentationContext();
    const targetSessionId = request?.cashSessionId ? String(request.cashSessionId) : null;
    if (!targetSessionId || !isCurrentCashPresentationContext(closeContext)) return { success: false };
    adminCashCloseContextsRef.current.set(targetSessionId, closeContext);
    try {
      const result = await cerrarCajaAdministrativamente(request);
      if (!result?.success && adminCashCloseContextsRef.current.get(targetSessionId) === closeContext) {
        adminCashCloseContextsRef.current.delete(targetSessionId);
      }
      return result;
    } catch (error) {
      if (adminCashCloseContextsRef.current.get(targetSessionId) === closeContext) {
        adminCashCloseContextsRef.current.delete(targetSessionId);
      }
      throw error;
    }
  };

  const handleAdminCashAuditClose = (result = null) => {
    if (!result?.closed) {
      setReviewCashSessionId(null);
      return;
    }
    const targetSessionId = result.cashSessionId ? String(result.cashSessionId) : null;
    const closeContext = targetSessionId
      ? adminCashCloseContextsRef.current.get(targetSessionId)
      : null;
    if (targetSessionId) adminCashCloseContextsRef.current.delete(targetSessionId);
    if (closeContext && isCurrentCashPresentationContext(closeContext)) {
      setReviewCashSessionId(null);
      setCashMovementPresentation(null);
      notifyCashSessionAttentionRefresh();
      const receiptInput = {
        session: result.cashSession || null,
        confirmedSessionId: result.cashSessionId || null,
        operationConfirmed: true,
        operationClosingMode: result.closingMode || null,
        source: 'close_cloud',
        cashAuthority: 'cloud',
        businessName,
        businessTimezone
      };
      setCashClosePresentationState({
        scopeKey: cashClosePresentationScope,
        sessionContextId: closeContext.cashSessionId,
        context: closeContext,
        receiptInput,
        presentationMode: 'result',
        sync: result.syncPending
          ? { status: 'pending', label: 'Pendiente de actualización', message: 'El cierre administrativo está confirmado; la actualización local todavía no se verificó.' }
          : { status: 'confirmed', label: 'Actualización confirmada', message: 'Caja verificó el cierre administrativo.' },
        backup: {
          local: { status: 'unavailable' },
          drive: { status: 'not_configured' },
          message: 'Este cierre administrativo no generó un respaldo automático. El resultado financiero quedó confirmado.',
          requiresAction: false,
          canRecover: false
        }
      });
    }
  };

  async function handleRetryPostCloseSync(receipt, closeContext) {
    const confirmedSessionId = receipt?.confirmedSessionId;
    const isCurrentCloseContext = () => isCurrentConfirmedCashCloseContext(closeContext, confirmedSessionId);
    if (!receipt || !isCurrentCloseContext()) return;
    const presentationScope = cashClosePresentationScope;
    setCashClosePresentationState((current) => current?.receiptInput === receipt
      && current.context === closeContext
      && isCurrentCloseContext()
      ? { ...current, sync: { status: 'pending', label: 'Actualizando', message: 'Se está verificando el estado de Caja.' } }
      : current);
    try {
      const syncResult = await sincronizarEstadoCaja();
      if (!isCurrentCloseContext()) return;
      const isPending = !syncResult
        || syncResult.success === false
        || syncResult.networkUnavailable === true
        || syncResult.stateKnown === false;
      setCashClosePresentationState((current) => current?.receiptInput === receipt
        && current.scopeKey === presentationScope
        && current.context === closeContext
        && isCurrentCloseContext()
        ? {
          ...current,
          sync: isPending
            ? { status: 'pending', label: 'Pendiente de actualización', message: syncResult?.message || 'Todavía no se confirmó la actualización local.' }
            : { status: 'confirmed', label: 'Actualización confirmada', message: 'Caja verificó el estado actual.' }
        }
        : current);
    } catch {
      if (!isCurrentCloseContext()) return;
      setCashClosePresentationState((current) => current?.receiptInput === receipt
        && current.scopeKey === presentationScope
        && current.context === closeContext
        && isCurrentCloseContext()
        ? { ...current, sync: { status: 'pending', label: 'Pendiente de actualización', message: 'No se pudo verificar el estado de Caja. El corte sigue confirmado.' } }
        : current);
    }
  }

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
        beginCashMovementForm('manual_entry', cashEntryModal);
      }

      // Ctrl+Shift+S: Nueva salida
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'S') {
        e.preventDefault();
        beginCashMovementForm('manual_exit', cashExitModal);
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
    isAuditOpen,
    beginCashMovementForm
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
    if (operationDisabled || isCashMovementLocked || cashMovementInFlightRef.current) return;
    const scope = cashMovementScope;
    if (!scope?.key || !cajaActual?.id) {
      setCashMovementState('diagnostic_unavailable');
      setCashMovementPresentation({
        scopeKey: scope?.key || null,
        operation: null,
        formAttemptId: null,
        message: CASH_MOVEMENT_IDENTITY_PENDING_MESSAGE,
        messageType: 'pending'
      });
      return;
    }
    const form = cashMovementFormRef.current;
    const presentationContext = captureCashPresentationContext();
    if (!form || form.operation !== operation || form.scopeKey !== scope.key
      || !areCashPresentationContextsEqual(form.presentationContext, presentationContext)
      || !isCurrentCashPresentationContext(form.presentationContext)) return;
    if (activeCashMovementLocks.has(scope.key)) return;
    currentCashMovementScopeKeyRef.current = scope.key;
    cashMovementInFlightRef.current = true;

    const idempotencyKey = generateIdempotencyKey({
      entityType: 'cash_session',
      operation,
      entityId: cajaActual?.id || 'active',
      prefix: 'cash_movement'
    });
    const attemptId = idempotencyKey;
    const isCurrentAttempt = () => activeCashMovementLocks.get(scope.key)?.attemptId === attemptId;
    let keepLocked = false;
    const createLock = ({
      state,
      message,
      messageType = 'pending',
      result = null,
      financialResolved = false,
      releaseStateAfterRefresh = null,
      releaseMessageAfterRefresh = null
    }) => ({
      attemptId,
      formAttemptId: form.formAttemptId,
      operation,
      scopeKey: scope.key,
      cashSessionId: scope.cashSessionId,
      actorKey: scope.actorKey,
      actorType: scope.actorType || null,
      actorId: scope.actorId || null,
      intentIds: [getCashMovementFinancialIntentId(result)].filter(Boolean),
      idempotencyKey: getCashMovementIdempotencyKey(result) || idempotencyKey,
      financialResolved,
      preflight: false,
      releaseStateAfterRefresh,
      releaseMessageAfterRefresh,
      state,
      message,
      messageType
    });
    const keepDefinitiveResultProtected = (result, message) => {
      const code = String(result?.code || result?.error?.code || result?.response?.code || '').toUpperCase();
      const hasIntentId = Boolean(getCashMovementFinancialIntentId(result));
      const isKnownPreflightRejection = !hasIntentId && CASH_MOVEMENT_PREFLIGHT_REJECTION_CODES.has(code);
      if (scope.isCloud && !isKnownPreflightRejection) {
        keepLocked = true;
        updateCashMovementLock(scope.key, createLock({
          state: 'receipt_pending',
          message: CASH_MOVEMENT_PENDING_MESSAGE,
          result
        }), undefined, undefined, attemptId);
      } else {
        keepLocked = true;
        updateCashMovementLock(scope.key, createLock({
          state: 'view_refresh_pending',
          message: CASH_MOVEMENT_REFRESH_PENDING_MESSAGE,
          messageType: 'refresh',
          result,
          financialResolved: true,
          releaseStateAfterRefresh: isKnownPreflightRejection ? 'preflight_rejected' : 'definitive_rejection',
          releaseMessageAfterRefresh: isKnownPreflightRejection
            ? `${message} No se envió el movimiento; Caja verificó el saldo actualizado.`
            : `${message} ${CASH_MOVEMENT_REJECTED_MESSAGE}`
        }), undefined, undefined, attemptId);
      }
      void refreshCashMovementLock();
    };
    try {
      const started = updateCashMovementLock(scope.key, createLock({
        state: 'submitting',
        message: 'Registrando el movimiento…',
        result: null
      }), undefined, undefined, null);
      if (!started) {
        cashMovementInFlightRef.current = false;
        return;
      }
      const result = await submit(idempotencyKey);
      if (!isCurrentAttempt()) return;
      if (isAmbiguousCashMovementResult(result)) {
        keepLocked = true;
        updateCashMovementLock(scope.key, createLock({
          state: 'receipt_pending', message: CASH_MOVEMENT_PENDING_MESSAGE, result
        }), undefined, undefined, attemptId);
        void refreshCashMovementLock();
        return;
      }

      if (result?.syncPending) {
        keepLocked = true;
        updateCashMovementLock(scope.key, createLock({
          state: 'projection_pending', message: CASH_MOVEMENT_SYNC_PENDING_MESSAGE, result
        }), undefined, undefined, attemptId);
        void refreshCashMovementLock();
        return;
      }

      if (result?.refreshPending) {
        keepLocked = true;
        updateCashMovementLock(scope.key, createLock({
          state: 'view_refresh_pending',
          message: CASH_MOVEMENT_REFRESH_PENDING_MESSAGE,
          messageType: 'refresh',
          result,
          financialResolved: true
        }), undefined, undefined, attemptId);
        return;
      }

      if (result !== true && result?.success !== true) {
        const message = result?.message || result?.error?.message || failureMessage;
        if (result?.definitive === true) {
          keepDefinitiveResultProtected(result, message);
          return;
        }
        keepLocked = true;
        updateCashMovementLock(scope.key, createLock({
          state: 'diagnostic_unavailable',
          message: CASH_MOVEMENT_IDENTITY_PENDING_MESSAGE,
          result
        }), undefined, undefined, attemptId);
        void refreshCashMovementLock();
        return;
      }

      if (isCurrentCashPresentationContext(presentationContext)
        && cashMovementFormRef.current?.formAttemptId === form.formAttemptId) {
        await onSuccess(result === true ? { success: true } : result);
      }
      if (!isCurrentAttempt()) return;
      if (updateCashMovementLock(
        scope.key,
        null,
        isCurrentCashPresentationContext(presentationContext)
          ? 'Movimiento confirmado y Caja verificó el saldo actualizado.'
          : '',
        isCurrentCashPresentationContext(presentationContext) ? 'success' : undefined,
        attemptId
      )) {
        consumeCashMovementFormForLock({ ...form, attemptId, operation, scopeKey: scope.key });
      }
    } catch (movementError) {
      if (!isCurrentAttempt()) return;
      if (isAmbiguousCashMovementResult(movementError)) {
        keepLocked = true;
        updateCashMovementLock(scope.key, createLock({
          state: 'receipt_pending', message: CASH_MOVEMENT_PENDING_MESSAGE, result: movementError
        }), undefined, undefined, attemptId);
        void refreshCashMovementLock();
        return;
      }
      if (movementError?.definitive === true) {
        keepDefinitiveResultProtected(movementError, movementError?.message || failureMessage);
        return;
      }
      keepLocked = true;
      updateCashMovementLock(scope.key, createLock({
        state: 'diagnostic_unavailable',
        message: CASH_MOVEMENT_IDENTITY_PENDING_MESSAGE,
        result: movementError
      }), undefined, undefined, attemptId);
      void refreshCashMovementLock();
    } finally {
      if (!keepLocked && isCurrentAttempt()) cashMovementInFlightRef.current = false;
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
    const closeContext = captureCashPresentationContext();
    if (!isCurrentCashPresentationContext(closeContext)) return;
    cashCloseInFlightRef.current = true;
    setBackupLoading(true);
    let backgroundBackupStarted = false;

    try {
      const result = await realizarAuditoriaYCerrar(montoFisicoTotal, montoFondoSiguienteTurno, comentarios);

      if (!result.success) {
        if (!isCurrentCashPresentationContext(closeContext)) return;
        if (result.error && result.error.details) {
          handleActionableError(result.error);
        } else {
          showMessageModal(`Error al cerrar caja: ${result.error}`, null, { type: 'error' });
        }
        return;
      }

      const confirmedSessionId = result.cashSessionId || cajaActual?.id || null;
      if (!isCurrentConfirmedCashCloseContext(closeContext, confirmedSessionId)) return;
      setCashMovementPresentation(null);
      const summary = result.summary
        ? { ...result.summary, cashSessionId: result.summary.cashSessionId || confirmedSessionId }
        : null;
      const receiptInput = {
        session: result.cashSession || null,
        summary,
        confirmedSessionId,
        operationConfirmed: true,
        operationClosingMode: 'normal',
        source: closeContext.authority === 'cloud' ? 'close_cloud' : 'close_local',
        cashAuthority: closeContext.authority,
        businessName,
        businessTimezone
      };

      const sync = result.syncPending
        ? { status: 'pending', label: 'Pendiente de actualización', message: 'El corte está confirmado; la actualización local todavía no se verificó.' }
        : { status: 'confirmed', label: 'Actualización confirmada', message: 'Caja verificó el estado del cierre.' };
      const hasValidDriveSession = Boolean(
        isDriveConnected
        && driveAuthValue
        && driveExpiryValue
        && driveExpiryValue > Date.now()
      );
      if (isDriveConnected && !hasValidDriveSession) markDriveNeedsReauth();

      const canRecoverBackup = settingsAccess.canAccessSection('backup');
      const initialBackup = {
        local: { status: 'pending' },
        drive: { status: hasValidDriveSession ? 'pending' : isDriveConnected ? 'unavailable' : 'not_configured' },
        message: 'El corte está confirmado. Se está preparando la copia local; Google Drive se verifica por separado.',
        requiresAction: true,
        canRecover: false,
        recoveryLabel: getBackupRecoveryLabel('BACKUP_FAILED')
      };
      setIsAuditOpen(false);
      setCashClosePresentationState({
        scopeKey: cashClosePresentationScope,
        sessionContextId: closeContext.cashSessionId,
        context: closeContext,
        receiptInput,
        backup: initialBackup,
        sync,
        presentationMode: 'result'
      });
      notifyCashSessionAttentionRefresh();

      const isCurrentCloseContext = () => isCurrentConfirmedCashCloseContext(closeContext, confirmedSessionId);
      const updateBackup = (backup) => {
        if (!isCurrentCloseContext()) return;
        setCashClosePresentationState((current) => current?.receiptInput === receiptInput
          && current.context === closeContext
          && isCurrentCloseContext()
          ? { ...current, backup }
          : current);
      };

      backgroundBackupStarted = true;
      void (async () => {
        let backupResult;
        let localBackup;
        setBackupLoading(true);
        try {
          if (!isCurrentCloseContext()) return;
          backupResult = await backupManager.backup({
            reason: 'cash_close',
            manual: true,
            includeBlob: hasValidDriveSession
          });
          if (!hasCreatedBackupFile(backupResult)) {
            const code = 'BACKUP_FILE_NOT_CONFIRMED';
            updateBackup({
              local: { status: 'failed' },
              drive: { status: 'unavailable' },
              message: getCashCloseBackupFailureMessage({ code }),
              requiresAction: true,
              canRecover: canRecoverBackup,
              recoveryLabel: getBackupRecoveryLabel(code)
            });
            return;
          }
          const partialCoverage = backupResult.warnings?.includes(BACKUP_WARNING_PARTIAL_COVERAGE);
          localBackup = { status: partialCoverage ? 'partial' : 'confirmed' };
          const coverageMessage = partialCoverage
            ? 'La copia local tiene cobertura parcial; resuelve las operaciones protegidas por su vía FIN01 antes de restaurarla.'
            : 'La copia local quedó confirmada.';
          updateBackup({
            local: localBackup,
            drive: { status: hasValidDriveSession ? 'pending_verification' : isDriveConnected ? 'unavailable' : 'not_configured' },
            message: `${coverageMessage}${hasValidDriveSession ? ' Google Drive todavía no está confirmado.' : isDriveConnected ? ' Google Drive requiere reconexión.' : ' Google Drive no estaba conectado.'}`,
            requiresAction: Boolean(partialCoverage || isDriveConnected || hasValidDriveSession),
            canRecover: canRecoverBackup,
            recoveryLabel: getBackupRecoveryLabel(partialCoverage ? 'BACKUP_PARTIAL_COVERAGE' : 'BACKUP_FAILED')
          });
        } catch (backupError) {
          const code = getBackupFailureCode(backupError);
          if (!['BACKUP_NOT_CONFIGURED', 'BACKUP_SESSION_LOCKED'].includes(code)) Logger.error('Fallo respaldo automatico', backupError);
          updateBackup({
            local: { status: backupError?.name === 'AbortError' ? 'unavailable' : 'failed' },
            drive: { status: 'unavailable' },
            message: backupError?.name === 'AbortError'
              ? 'El corte está confirmado, pero se canceló el respaldo local. Puedes revisar Configuración > Respaldos sin repetir el corte.'
              : getCashCloseBackupFailureMessage(backupError),
            requiresAction: true,
            canRecover: canRecoverBackup,
            recoveryLabel: getBackupRecoveryLabel(code)
          });
          return;
        } finally {
          setBackupLoading(false);
        }

        if (!hasValidDriveSession || !backupResult || !isCurrentCloseContext()) {
          if (hasValidDriveSession && !isCurrentCloseContext()) {
            updateBackup({
              local: localBackup,
              drive: { status: 'unavailable' },
              message: 'La copia local quedó confirmada, pero cambió el contexto antes de verificar Google Drive. Revisa Respaldos en el negocio activo.',
              requiresAction: true,
              canRecover: canRecoverBackup,
              recoveryLabel: getBackupRecoveryLabel('DRIVE_UPLOAD_UNCONFIRMED')
            });
          } else if (!hasValidDriveSession && !isDriveConnected) {
            updateBackup({
              local: localBackup,
              drive: { status: 'not_configured' },
              message: localBackup.status === 'partial'
                ? 'La copia local quedó confirmada con cobertura parcial; resuelve las operaciones protegidas por FIN01. Google Drive no estaba conectado.'
                : 'La copia local quedó confirmada. Google Drive no estaba conectado.',
              requiresAction: localBackup.status === 'partial',
              canRecover: localBackup.status === 'partial' && canRecoverBackup,
              recoveryLabel: getBackupRecoveryLabel('BACKUP_PARTIAL_COVERAGE')
            });
          }
          return;
        }

        updateBackup({
          local: localBackup,
          drive: { status: 'pending_verification' },
          message: 'La copia local quedó confirmada. Google Drive está pendiente de verificación.',
          requiresAction: true,
          canRecover: false,
          recoveryLabel: getBackupRecoveryLabel('DRIVE_UPLOAD_UNCONFIRMED')
        });
        try {
          const driveResult = await googleDriveService.uploadBackup(
            driveAuthValue,
            backupResult.blob,
            backupResult.fileName
          );
          if (driveResult?.uploadStatus === 'verification_pending') {
            const failed = driveResult.transferStatus === 'failed'
              || driveResult.transferStatus === 'not_started'
              || driveResult.verificationStatus === 'failed';
            updateBackup({
              local: localBackup,
              drive: { status: failed ? 'failed' : 'pending_verification' },
              message: driveResult.transferStatus === 'pending'
                ? 'La copia local quedó confirmada. No se pudo determinar si Google Drive terminó la transferencia; revisa Drive antes de volver a intentarlo.'
                : driveResult.transferStatus === 'not_started'
                  ? 'La copia local quedó confirmada. No se pudo iniciar una sesión utilizable en Google Drive; revisa Drive antes de volver a intentarlo.'
                  : driveResult.transferStatus === 'failed'
                    ? 'La copia local quedó confirmada. La sesión de subida expiró y Google Drive no confirmó la transferencia.'
                    : driveResult.verificationStatus === 'failed'
                      ? 'La copia local quedó confirmada. Google Drive no pudo verificar nombre, negocio o tamaño remoto; se conservaron las copias anteriores.'
                      : 'La copia local quedó confirmada. La transferencia a Google Drive terminó, pero su verificación sigue pendiente.',
              requiresAction: true,
              canRecover: canRecoverBackup,
              recoveryLabel: getBackupRecoveryLabel(failed ? 'DRIVE_UPLOAD_FAILED' : 'DRIVE_UPLOAD_UNCONFIRMED')
            });
          } else if (driveResult?.uploadStatus !== 'confirmed') {
            throw new Error('DRIVE_UPLOAD_UNCONFIRMED');
          } else if (driveResult.cleanupStatus === 'pending') {
            updateBackup({
              local: localBackup,
              drive: { status: 'confirmed' },
              message: driveResult.cleanupReason === 'reauth_required'
                ? 'La copia local y la subida a Google Drive quedaron confirmadas. Se conservaron copias anteriores porque la sesión expiró antes de limpiarlas.'
                : 'La copia local y la subida a Google Drive quedaron confirmadas. La limpieza de copias anteriores está pendiente; se conservaron.',
              requiresAction: true,
              canRecover: canRecoverBackup,
              recoveryLabel: getBackupRecoveryLabel('DRIVE_CLEANUP_PENDING')
            });
          } else {
            updateBackup({
              local: localBackup,
              drive: { status: 'confirmed' },
              message: localBackup.status === 'partial'
                ? 'La copia local y la subida a Google Drive quedaron confirmadas; la copia local conserva cobertura parcial. Resuelve las operaciones protegidas por FIN01.'
                : 'La copia local y la subida a Google Drive quedaron confirmadas.',
              requiresAction: localBackup.status === 'partial',
              canRecover: localBackup.status === 'partial' && canRecoverBackup,
              recoveryLabel: getBackupRecoveryLabel('BACKUP_PARTIAL_COVERAGE')
            });
          }
        } catch (driveError) {
          Logger.error('Fallo respaldo automatico en Google Drive', driveError);
          updateBackup({
            local: localBackup,
            drive: { status: 'failed' },
            message: driveError.status === 401 || driveError.code === 'AUTH_REQUIRED'
              ? 'La copia local quedó confirmada, pero la sesión de Google expiró y no se confirmó la subida.'
              : driveError.code === 'BACKUP_PERMISSION_REQUIRED'
                ? 'La copia local quedó confirmada, pero este usuario no tiene permiso para subir copias a Google Drive.'
                : 'La copia local quedó confirmada, pero no se confirmó la subida a Google Drive.',
            requiresAction: true,
            canRecover: canRecoverBackup,
            recoveryLabel: getBackupRecoveryLabel(getBackupFailureCode(driveError))
          });
        }
      })();
    } finally {
      cashCloseInFlightRef.current = false;
      if (!backgroundBackupStarted) setBackupLoading(false);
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
      <CajaPageShell status="Sincronizando" statusTone="info" cashClosePresentation={cashClosePresentation}>
        {isCloudCash ? <CashVerificationNotice key={runtimeKey} /> : (
          <div className="ui-loading-state caja-loading" role="status" aria-live="polite">
            <div className="ui-spinner spinner-loader"></div>
            <p>Sincronizando caja inteligente...</p>
          </div>
        )}
      </CajaPageShell>
    );
  }

  if (estadoCaja === 'error') {
    return (
      <CajaPageShell
        status={networkUnavailable ? 'Verificación pendiente' : 'No disponible'}
        statusTone={networkUnavailable ? 'warning' : 'danger'}
        sectionLabel="Estado de Caja"
        cashClosePresentation={cashClosePresentation}
      >
        <div className="ui-error-state caja-loading" role="alert">
          {networkUnavailable ? (
            <CashNetworkRecoveryBanner onRetry={handleRetryVerification} isRetrying={isRetrying} />
          ) : (
            <>
              <p>{error || 'No se pudo cargar el estado de caja.'}</p>
              <button type="button" className="ui-button ui-button--primary btn btn-primary" ref={recoverySurface} onClick={sincronizarEstadoCaja}>
                Reintentar
              </button>
            </>
          )}
        </div>
      </CajaPageShell>
    );
  }

  if (estadoCaja === 'financial_handoff_required' || estadoCaja === 'financial_blocked') {
    const handoffRequired = estadoCaja === 'financial_handoff_required';
    const stationMismatch = financialCode === 'CASH_SESSION_STATION_MISMATCH';
    const authorityUnavailable = financialCode === 'CASH_AUTHORITY_UNAVAILABLE';
    const stationSession = aperturaPendiente?.stationOpenCashSession || null;
    return (
      <CajaPageShell
        surface={protectedSurface} status={handoffRequired ? 'Pendiente de cierre' : networkUnavailable ? 'Solo consulta' : 'Operaciones protegidas'}
        statusTone={handoffRequired || networkUnavailable ? 'warning' : 'danger'}
        sectionLabel="Resolución financiera"
        cashClosePresentation={cashClosePresentation}
      >
          <CajaPostDowngradeReconciliationPanel businessTimezone={businessTimezone} />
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
          ) : authorityUnavailable ? (
            <div className="ui-alert ui-alert--warning" role="alert">
              <strong>Autoridad financiera no disponible.</strong>
              <p>No se pudo acreditar si Caja debe operar en modo Local o Cloud. No se registró ninguna operación financiera.</p>
            </div>
          ) : (
            <div className="ui-alert ui-alert--warning" role="alert">
              <strong>No se puede verificar la estación financiera.</strong>
              <p>La caja permanece protegida. Conéctate o completa la recuperación administrativa antes de realizar operaciones de efectivo.</p>
            </div>
          )}
          {showBusinessCashSummary && (
            <BusinessCashSummaryBoundary
              coverage={businessCoverage}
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
          {adminAuthorized && <CajaLegacyCashTransition sessions={legacyAdminCashSessions} pendingAdoptions={legacyCashAdoptionRecoveries} isReadOnly={isCloudCashReadOnly} isAdopting={isLegacyCashAdoptionInFlight} businessTimezone={businessTimezone} onAdopt={handleAdoptLegacyCashSession} onRecover={handleAdoptLegacyCashSession} onReview={(session) => setReviewCashSessionId(session.id)} />}
          <CajaHistoryList key={`${cashHistoryGeneration}:${isCloudCashReadOnly}`} historial={historialCajas} isCloudCash={isCloudCash} isReadOnly={isCloudCashReadOnly} readCashHistory={readCashHistory} historyPreferenceScope={cashHistoryPreferenceScope} businessName={businessName} businessTimezone={businessTimezone} />
          <FinancialDiagnosticsPanel
            balancePending={balancePending}
            enabled={Boolean(isCloudCash)}
            onFinancialIntentUpdated={handleFinancialIntentUpdated}
            onDiagnosticsRefreshed={handleFinancialDiagnosticsRefreshed}
          />
          {showAdminAuditPanel && (
            <Suspense fallback={<div className="ui-loading-state" role="status">Cargando auditoría de Caja…</div>}>
              <LazyCajaStaffAuditPanel
                key={`staff-audit:${cashHistoryGeneration}:${isCloudCashReadOnly}`}
                businessTimezone={businessTimezone}
                isCloudCash={isCloudCash}
                adminCashSessions={adminCashSessions}
                adminCashSessionsSource={isCloudCashReadOnly ? 'cached' : 'cloud'}
                auditContextKey={cashHistoryPreferenceScope || cashActor?.actorKey || 'cloud-audit'}
                listCashSessionsForAudit={listCashSessionsForAudit}
                isReadOnly={isCloudCashReadOnly}
                onReviewSession={(session) => setReviewCashSessionId(session.id)}
              />
            </Suspense>
          )}
          {adminAuthorized && <CajaAdminCashAuditModal
            cashSessionId={reviewCashSessionId}
            onClose={handleAdminCashAuditClose}
            getCashSessionDetailForAudit={getCashSessionDetailForAudit}
            cerrarCajaAdministrativamente={closeAdminCashSessionForPresentation}
            isReadOnly={isCloudCashReadOnly}
            businessTimezone={businessTimezone}
          />}
      </CajaPageShell>
    );
  }

  if (estadoCaja === 'needs_opening') {
    const openingHeaderStatus = isCloudCashReadOnly
      ? { label: 'Solo consulta', tone: 'warning' }
      : networkUnavailable || stateKnown !== true
        ? { label: 'Verificación pendiente', tone: 'info' }
        : null;

    return (
      <CajaPageShell
        surface={operationalSurface} status={openingHeaderStatus?.label}
        statusTone={openingHeaderStatus?.tone}
        sectionLabel="Gestión de Caja"
        cashClosePresentation={cashClosePresentation}
      >
        <CajaPostDowngradeReconciliationPanel businessTimezone={businessTimezone} />
        {networkUnavailable && (
          <CashNetworkRecoveryBanner onRetry={handleRetryVerification} isRetrying={isRetrying} />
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
          <div className="caja-opening-layout">
            <CajaOpeningPanel
              aperturaPendiente={aperturaPendiente}
              onOpen={handleCajaOpening}
              cashActor={cashActor}
              isCloudCash={isCloudCash}
              isReadOnly={isCloudCashReadOnly}
            />
            {adminAuthorized && <CajaLegacyCashTransition
              sessions={legacyAdminCashSessions}
              pendingAdoptions={legacyCashAdoptionRecoveries}
              isReadOnly={isCloudCashReadOnly}
              isAdopting={isLegacyCashAdoptionInFlight}
              businessTimezone={businessTimezone}
              onAdopt={handleAdoptLegacyCashSession}
              onRecover={handleAdoptLegacyCashSession}
              onReview={(session) => setReviewCashSessionId(session.id)}
            />}
            <FinancialDiagnosticsPanel
              balancePending={balancePending}
              enabled={Boolean(isCloudCash)}
              onFinancialIntentUpdated={handleFinancialIntentUpdated}
              onDiagnosticsRefreshed={handleFinancialDiagnosticsRefreshed}
            />
          </div>
        </div>

        <div
          id="caja-section-movimientos" role="tabpanel" aria-labelledby="caja-tab-movimientos"
          hidden={activeCajaSection !== 'movimientos'} className="caja-section-panel caja-section-panel--list"
        >
          {visibleVisitedSections.has('movimientos') && (
            <CajaHistoryList movementMode readClosedMovements={readClosedMovements}
              key={JSON.stringify([currentCashPresentationContext.contextKey,
                isCloudCashReadOnly, cashActor?.isStaff, aperturaPendiente?.cashStationId, aperturaPendiente?.localStationKey])}
              isCloudCash={isCloudCash} isReadOnly={isCloudCashReadOnly} readCashHistory={readCashHistory}
              historyPreferenceScope={cashHistoryPreferenceScope} businessTimezone={businessTimezone} />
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
            <CajaHistoryList
              key={`${cashHistoryGeneration}:${isCloudCashReadOnly}`}
              historial={historialCajas}
              isCloudCash={isCloudCash}
              isReadOnly={isCloudCashReadOnly}
              readCashHistory={readCashHistory}
              historyPreferenceScope={cashHistoryPreferenceScope}
              businessName={businessName}
              businessTimezone={businessTimezone}
            />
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
                <BusinessCashSummaryBoundary
                  businessTimezone={businessTimezone}
                  coverage={businessCoverage}
                  adminOpenSessions={adminCashSessions}
                  cajaActual={cajaActual}
                  currentStationId={aperturaPendiente?.cashStationId || aperturaPendiente?.localStationKey}
                  currentStationIdentityVerified={aperturaPendiente?.cashStationIdentityVerified}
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
                    <summary>Cajas cerradas · <span>Auditoría de cajas</span></summary>
                    {hasOpenedStaffAudit && staffAuditPanel}
                  </details>
                )}
              </div>
            )}
          </div>
        )}

        {showStandaloneStaffAudit && (
          <div
            id="caja-section-auditoria"
            role="tabpanel"
            aria-labelledby="caja-tab-auditoria"
            hidden={activeCajaSection !== 'auditoria'}
            className="caja-section-panel caja-section-panel--list"
          >
            {visibleVisitedSections.has('auditoria') && staffAuditPanel}
          </div>
        )}

        {adminAuthorized && <CajaAdminCashAuditModal
          cashSessionId={reviewCashSessionId}
          onClose={handleAdminCashAuditClose}
          getCashSessionDetailForAudit={getCashSessionDetailForAudit}
          cerrarCajaAdministrativamente={cerrarCajaAdministrativamente}
          isReadOnly={isCloudCashReadOnly}
          businessTimezone={businessTimezone}
        />}
      </CajaPageShell>
    );
  }

  // ============================================================
  // RENDER PRINCIPAL (progressive disclosure)
  return (
    <CajaPageShell
      surface={operationalSurface}
      status={checkingCash ? 'Verificando Caja…' : isCloudCashReadOnly
        ? 'Solo consulta'
        : isCashMovementLocked || stateKnown === false
          ? 'Verificación pendiente'
          : estadoCaja === 'open' ? 'Turno activo' : 'Estado no disponible'}
      statusTone={checkingCash ? 'info' : isCloudCashReadOnly || isCashMovementLocked || stateKnown === false || estadoCaja !== 'open' ? 'warning' : 'success'}
      sectionLabel="Gestión de Caja"
      cashClosePresentation={cashClosePresentation}
    >
        <CajaPostDowngradeReconciliationPanel businessTimezone={businessTimezone} />
        {networkUnavailable && (
          <CashNetworkRecoveryBanner onRetry={handleRetryVerification} isRetrying={isRetrying} />
        )}
        {isCloudCashReadOnly && !networkUnavailable && (
          <div className="ui-alert ui-alert--warning caja-readonly-notice" role="alert">
            <strong>Caja en modo de solo consulta</strong>
            <p>Los movimientos, la apertura y el cierre están bloqueados hasta confirmar el estado financiero. Puedes consultar el saldo, los movimientos y el historial. Revisa Diagnóstico financiero y sigue solo las acciones que estén habilitadas.</p>
          </div>
        )}
        {checkingCash && <CashVerificationNotice key={currentCashPresentationContext.contextKey} />}
        {['receipt_pending', 'projection_pending', 'diagnostic_unavailable'].includes(cashMovementState)
          && !cashEntryModal.isOpen && !cashExitModal.isOpen && !cashAdjustmentModal.isOpen && (
          <div className="ui-alert ui-alert--warning caja-cash-operation-pending" role="alert">
            <strong>{cashMovementState === 'diagnostic_unavailable'
              ? 'Diagnóstico de movimientos no disponible'
              : cashMovementState === 'projection_pending'
                ? 'Actualización local pendiente'
                : 'Movimiento pendiente de verificación'}</strong>
            <p>{cashMovementPageMessage || CASH_MOVEMENT_PENDING_MESSAGE}</p>
            <button type="button" className="ui-button ui-button--secondary" onClick={handleReviewPendingCashMovement}>
              Revisar diagnóstico financiero
            </button>
            {cashMovementState === 'diagnostic_unavailable' && (
              <button type="button" className="ui-button ui-button--secondary" onClick={handleRetryCashMovementVerification}>
                Reintentar verificación segura
              </button>
            )}
          </div>
        )}
        {cashMovementState === 'view_refresh_pending'
          && !cashEntryModal.isOpen && !cashExitModal.isOpen && !cashAdjustmentModal.isOpen && (
          <div className="ui-alert ui-alert--warning caja-cash-operation-pending" role="alert">
            <strong>Saldo de Caja sin verificar</strong>
            <p>{currentCashMovementLock?.intentIds?.length || currentCashMovementLock?.idempotencyKey
              ? cashMovementPageMessage || CASH_MOVEMENT_REFRESH_PENDING_MESSAGE
              : 'Caja no pudo verificar el saldo actualizado. Vuelve a verificar antes de registrar movimientos.'}</p>
            <button type="button" className="ui-button ui-button--secondary" onClick={handleRetryCashMovementVerification}>
              Reintentar verificación de Caja
            </button>
          </div>
        )}
        {cashMovementState === 'recovery_completed'
          && cashMovementPresentation?.scopeKey === (cashMovementScope?.key || null)
          && cashMovementPresentation.messageType === 'success' && (
          <div className="ui-alert ui-alert--success caja-cash-operation-recovered" role="status">
            <p>{cashMovementPresentation.message || CASH_MOVEMENT_RECOVERY_COMPLETE_MESSAGE}</p>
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
              balancePending={balancePending}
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
              estadoCaja={estadoCaja}
              isBackupLoading={isBackupLoading}
              isCloudCash={isCloudCash}
              isReadOnly={isCloudCashReadOnly}
              showReadOnlyNotice={false}
              isOperationLocked={isCashMovementLocked}
              cashActor={cashActor}
              readOnlyMessage={CLOUD_CASH_READ_ONLY_MESSAGE}
              onCorte={handlePrimaryCashClose}
              onEntrada={() => beginCashMovementForm('manual_entry', cashEntryModal)}
              onSalida={() => beginCashMovementForm('manual_exit', cashExitModal)}
              onAjuste={() => beginCashMovementForm('manual_adjustment', cashAdjustmentModal)}
            />

            {adminAuthorized && <CajaLegacyCashTransition
              sessions={legacyAdminCashSessions}
              pendingAdoptions={legacyCashAdoptionRecoveries}
              isReadOnly={isCloudCashReadOnly}
              isAdopting={isLegacyCashAdoptionInFlight}
              businessTimezone={businessTimezone}
              onAdopt={handleAdoptLegacyCashSession}
              onRecover={handleAdoptLegacyCashSession}
              onReview={(session) => setReviewCashSessionId(session.id)}
            />}

            {isCloudCash && !showBusinessCashSummary && (
              <FinancialDiagnosticsPanel
                balancePending={balancePending}
                enabled
                onFinancialIntentUpdated={handleFinancialIntentUpdated}
                onDiagnosticsRefreshed={handleFinancialDiagnosticsRefreshed}
              />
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
            <OpenCashMovementViews
              key={`open-movements:${openMovementViewContextKey}`}
              movimientos={movimientosCaja}
              isCloudCash={isCloudCash}
              isReadOnly={isCloudCashReadOnly}
              readCashHistory={readCashHistory}
              readClosedMovements={readClosedMovements}
              historyPreferenceScope={cashHistoryPreferenceScope}
              businessName={businessName}
              businessTimezone={businessTimezone}
              isSectionActive={activeCajaSection === 'movimientos'}
            />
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
            <CajaHistoryList key={`${cashHistoryGeneration}:${isCloudCashReadOnly}`} historial={historialCajas} isCloudCash={isCloudCash} isReadOnly={isCloudCashReadOnly} readCashHistory={readCashHistory} historyPreferenceScope={cashHistoryPreferenceScope} businessName={businessName} businessTimezone={businessTimezone} />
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
                <BusinessCashSummaryBoundary
                  businessTimezone={businessTimezone}
                  coverage={businessCoverage}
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
                    <summary>Cajas cerradas · <span>Auditoría de cajas</span></summary>
                    {hasOpenedStaffAudit && staffAuditPanel}
                  </details>
                )}

                <FinancialDiagnosticsPanel
                  balancePending={balancePending}
                  enabled={Boolean(isCloudCash)}
                  initiallyExpanded={false}
                  onFinancialIntentUpdated={handleFinancialIntentUpdated}
                  onDiagnosticsRefreshed={handleFinancialDiagnosticsRefreshed}
                />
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
          onClose={closeCashEntryForm}
          onSubmit={handleEntradaSubmit}
          isDisabled={cashMovementDisabled}
          operationMessage={getCashMovementFormPresentation('manual_entry', cashEntryFormAttemptId)?.message || ''}
          operationMessageType={getCashMovementFormPresentation('manual_entry', cashEntryFormAttemptId)?.messageType || 'error'}
          onReviewFinancialStatus={handleReviewPendingCashMovement}
          onRetryCashVerification={handleRetryCashMovementVerification}
        />

        <CashExitModal
          show={cashExitModal.isOpen}
          onClose={closeCashExitForm}
          onSubmit={handleSalidaSubmit}
          isDisabled={cashMovementDisabled}
          operationMessage={getCashMovementFormPresentation('manual_exit', cashExitFormAttemptId)?.message || ''}
          operationMessageType={getCashMovementFormPresentation('manual_exit', cashExitFormAttemptId)?.messageType || 'error'}
          onReviewFinancialStatus={handleReviewPendingCashMovement}
          onRetryCashVerification={handleRetryCashMovementVerification}
        />

        <CashAdjustmentModal
          show={cashAdjustmentModal.isOpen}
          onClose={closeCashAdjustmentForm}
          onConfirm={handleAjusteSubmit}
          totalTeorico={totalTeorico}
          isDisabled={cashMovementDisabled}
          operationMessage={getCashMovementFormPresentation('manual_adjustment', cashAdjustmentFormAttemptId)?.message || ''}
          operationMessageType={getCashMovementFormPresentation('manual_adjustment', cashAdjustmentFormAttemptId)?.messageType || 'error'}
          onReviewFinancialStatus={handleReviewPendingCashMovement}
          onRetryCashVerification={handleRetryCashMovementVerification}
        />

        <AuditModal
          show={isAuditOpen}
          onClose={() => !operationDisabled && setIsAuditOpen(false)}
          onConfirmAudit={handleAuditConfirm}
          caja={cajaActual}
          calcularTeorico={calcularTotalTeorico}
          isProcessing={isBackupLoading}
        />
        {adminAuthorized && <CajaAdminCashAuditModal
          cashSessionId={reviewCashSessionId}
          onClose={handleAdminCashAuditClose}
          getCashSessionDetailForAudit={getCashSessionDetailForAudit}
          cerrarCajaAdministrativamente={cerrarCajaAdministrativamente}
          isReadOnly={isCloudCashReadOnly}
          businessTimezone={businessTimezone}
        />}

        <ResumenEstadisticoModal
          show={showResumen}
          onClose={() => setShowResumen(false)}
          resumenData={resumenData}
          maxCashThreshold={CAJA_CONFIG?.MAX_CASH_THRESHOLD}
          isDisabled={isBackupLoading}
        />
    </CajaPageShell>
  );
}
