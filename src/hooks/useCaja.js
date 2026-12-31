import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { showConfirmModal, showMessageModal } from '../services/utils';
import Logger from '../services/Logger';
import { Money } from '../utils/moneyMath';
import { MOVIMIENTO_TIPOS, CAJA_CONFIG } from '../services/cajaService';
import { cashRepository } from '../services/cash/cashRepository';
import {
  FINANCIAL_DATA_AUTHORITY,
  isSameFinancialAuthorityScope
} from '../services/auth/financialDataAuthority';
import { actorRuntimeController } from '../services/auth/actorRuntimeController';
import { CASH_CLOUD_OFFLINE_MESSAGE } from '../services/cash/cashActor';
import {
  CASH_NETWORK_UNAVAILABLE_CODE,
  CASH_NETWORK_UNAVAILABLE_MESSAGE,
  isCashNetworkUnavailableError
} from '../services/cash/cashNetwork';
import {
  areCashStationsEquivalent,
  isCanonicalCashStation,
  isLocalStationKey
} from '../services/cash/cashStation';
import {
  commercialTicketSummaryFromAggregate,
  resolveCashSessionAmounts
} from '../services/cajaProjection';
import {
  getCashSessionStationLabel,
  hasCompleteBusinessCashCoverage,
  isReliableBusinessCashSessionIdentity
} from '../services/cash/businessCashSummary';
import {
  createCashReportFilename,
  formatCashReportAmount,
  formatCloudCashReportAmount,
  serializeCashReportCsv
} from '../services/cash/cashReportCsv';
import { formatBusinessInstant } from '../utils/businessTime';
import { getFinancialTimeoutMs, withFinancialTimeout } from '../services/financial/financialTimeout';
import { useAppStore } from '../store/useAppStore';
import { getCancellationCashRefreshRoute, isCancellationCashEventForScope } from '../services/financial/cancellationCashRefreshRoute';
import {
  CASH_OPENING_POLICY,
  CASH_OPENING_POLICY_EVENT,
  buildAutomaticOpeningData,
  buildManualOpeningData,
  getCashOpeningPolicy,
  setCashOpeningPolicy as persistCashOpeningPolicy
} from '../services/cashOpeningPolicyService.js';

const zeroTotals = { ventasContado: '0', abonosFiado: '0' };
const CACHE_TTL_MS = 5000;

const isLocalCashMode = (mode) => mode?.authority
  ? mode.authority === FINANCIAL_DATA_AUTHORITY.LOCAL
  : !mode?.cloudEnabled;

const matchesCashScope = (left, right) => left?.licenseKey === right?.licenseKey
  && left?.actor?.actorKey === right?.actor?.actorKey
  && left?.cloudEnabled === right?.cloudEnabled
  && (left?.authority || (left?.cloudEnabled ? 'cloud' : 'local'))
    === (right?.authority || (right?.cloudEnabled ? 'cloud' : 'local'))
  && (!left?.authoritySnapshot || !right?.authoritySnapshot
    || isSameFinancialAuthorityScope(left.authoritySnapshot, right.authoritySnapshot));

const getActorRuntimeIdentity = (runtime = {}) => JSON.stringify([
  runtime.generation ?? null,
  runtime.status || null,
  runtime.sessionId || null,
  runtime.actorType || null,
  runtime.actorId || null,
  runtime.actorKey || null,
  runtime.deviceRef || null,
  JSON.stringify(runtime.permissions || []),
  runtime.tenant?.opaqueId || null,
  runtime.tenant?.databaseName || null,
  runtime.tenant?.generation ?? null
]);
const getActorRuntimeIdentitySnapshot = () => getActorRuntimeIdentity(actorRuntimeController.getState());

const getCashAuthorityIdentity = (mode = {}) => JSON.stringify([
  mode.licenseKey || null,
  mode.actor?.actorKey || null,
  mode.actor?.actorType || null,
  mode.actor?.actorId || null,
  mode.actor?.deviceRole || null,
  mode.actor?.staffUserId || null,
  mode.actor?.adminUserId || null,
  Boolean(mode.actor?.isStaff),
  Boolean(mode.cloudEnabled),
  mode.authority || (mode.cloudEnabled ? 'cloud' : 'local'),
  mode.authoritySnapshot?.dataAuthority || null,
  mode.authoritySnapshot?.scope?.licenseKey || null,
  mode.authoritySnapshot?.scope?.actorKey || null,
  mode.authoritySnapshot?.scope?.actorType || null,
  mode.authoritySnapshot?.scope?.actorId || null,
  mode.authoritySnapshot?.scope?.planCode || null,
  mode.authoritySnapshot?.scope?.tenant?.opaqueId || null,
  mode.authoritySnapshot?.scope?.tenant?.databaseName || null,
  mode.authoritySnapshot?.scope?.tenant?.generation ?? null,
  JSON.stringify(mode.authoritySnapshot?.scope?.capabilities || {})
]);

const isOpenCashSession = (cashSession) => (
  cashSession?.estado === 'abierta' || cashSession?.status === 'open'
);

const getSessionStationId = (cashSession) => [
  cashSession?.cashStationId,
  cashSession?.cash_station_id,
  cashSession?.metadata?.cashStationId,
  cashSession?.metadata?.cash_station_id
].find((value) => isCanonicalCashStation(value)) || null;

const getSessionLocalStationKey = (cashSession) => [
  cashSession?.localStationKey,
  cashSession?.local_station_key,
  cashSession?.cashStationId,
  cashSession?.cash_station_id,
  cashSession?.metadata?.localStationKey,
  cashSession?.metadata?.local_station_key
].find((value) => isLocalStationKey(value)) || null;

const getSessionActorKey = (cashSession) => cashSession?.actorKey || cashSession?.actor_key || null;

const isSessionFromStation = (cashSession, cashStationId, localStationKey) => {
  const expectedCloudStation = isCanonicalCashStation(cashStationId) ? cashStationId : null;
  if (expectedCloudStation) {
    return Boolean(
      getSessionStationId(cashSession)
      && areCashStationsEquivalent(getSessionStationId(cashSession), expectedCloudStation)
    );
  }
  return Boolean(
    localStationKey
    && getSessionLocalStationKey(cashSession)
    && areCashStationsEquivalent(getSessionLocalStationKey(cashSession), localStationKey)
  );
};

const isSessionForStation = (cashSession, cashStationId, actorKey = null, localStationKey = null) => {
  const expectedCloudStation = isCanonicalCashStation(cashStationId) ? cashStationId : null;
  const expectedLocalStation = localStationKey
    || (isLocalStationKey(cashStationId) ? cashStationId : null);
  const stationMatches = expectedCloudStation
    ? Boolean(
      getSessionStationId(cashSession)
      && areCashStationsEquivalent(getSessionStationId(cashSession), expectedCloudStation)
    )
    : expectedLocalStation
      ? Boolean(
        getSessionLocalStationKey(cashSession)
        && areCashStationsEquivalent(getSessionLocalStationKey(cashSession), expectedLocalStation)
      )
      : false;
  return Boolean(
    isOpenCashSession(cashSession)
    && stationMatches
    && (!actorKey || getSessionActorKey(cashSession) === actorKey)
  );
};

const createCajaNeedsOpeningError = (message = 'La caja requiere apertura manual. Confirma el fondo inicial.') => {
  const error = new Error(message);
  error.code = 'CAJA_NEEDS_OPENING';
  return error;
};

const createCloudCashOfflineError = ({ networkUnavailable = false } = {}) => {
  const error = new Error(networkUnavailable ? CASH_NETWORK_UNAVAILABLE_MESSAGE : CASH_CLOUD_OFFLINE_MESSAGE);
  error.code = networkUnavailable ? CASH_NETWORK_UNAVAILABLE_CODE : 'CLOUD_CASH_OFFLINE';
  return error;
};

const createCashFinancialGateError = (code, message) => {
  const error = new Error(message || code);
  error.code = code;
  return error;
};

const switchCashOpeningToManual = () => {
  const storeSetter = useAppStore.getState?.().setCashOpeningPolicy;
  if (typeof storeSetter === 'function') {
    storeSetter(CASH_OPENING_POLICY.MANUAL);
    return;
  }

  persistCashOpeningPolicy(CASH_OPENING_POLICY.MANUAL);
};

const getNextOpeningSuggestion = (sessions = [], cashStationId = null, localStationKey = null) => {
  const lastClosed = sessions.filter(Boolean).find((cashSession) => (
    cashSession.estado === 'cerrada'
    && isSessionFromStation(cashSession, cashStationId, localStationKey)
  ));
  return lastClosed
    ? (lastClosed.monto_fondo_siguiente_turno ?? lastClosed.monto_cierre ?? '0')
    : '0';
};

const hasPreviousShiftFundReference = (cashSession) => {
  if (!cashSession) return false;
  const counted = cashSession.monto_cierre ?? cashSession.closing_counted_amount;
  const nextShiftFund = cashSession.monto_fondo_siguiente_turno ?? cashSession.next_shift_fund;
  return counted !== null
    && counted !== undefined
    && nextShiftFund !== null
    && nextShiftFund !== undefined
    && cashSession.closingMode !== 'admin_unverified'
    && cashSession.closing_mode !== 'admin_unverified';
};

const normalizeRepositoryResult = (result = {}) => {
  const mode = result.mode || cashRepository.getMode();
  // Keep the original RPC rows available to the integrity check before the repository projection drops malformed records.
  const raw = result.response?.admin_open_sessions ?? result.admin_open_sessions;
  const license = mode.licenseDetails?.license_id || mode.licenseDetails?.id || mode.licenseKey;
  const belongsToBusiness = (row) => {
    const id = row?.license_id ?? row?.licenseId;
    return row && (id === undefined || id === null || !license || id === license);
  };
  const rows = result.adminOpenSessions ?? result.admin_open_sessions;
  const administrative = Array.isArray(rows)
    ? rows.filter((row) => belongsToBusiness(row) && isReliableBusinessCashSessionIdentity(row, license))
    : [];
  const ownSession = result.cashSession ?? result.cash_session;
  const financialState = result.financialState || result.financial_state || null;
  const financialStatus = result.financialStatus || financialState?.status || null;
  const stationFinancialStatus = result.stationFinancialStatus ?? result.station_financial_status ?? null;
  const stationFinancialStatusConflict = result.stationFinancialStatusConflict === true;
  const cashStationId = result.cashStationId || result.cash_station_id || null;
  const stationOpenCashSession = result.stationOpenCashSession || result.station_open_cash_session || null;
  const networkUnavailable = Boolean(
    result.networkUnavailable
    || financialState?.networkUnavailable
    || result.financialCode === CASH_NETWORK_UNAVAILABLE_CODE
    || financialState?.code === CASH_NETWORK_UNAVAILABLE_CODE
  );
  const stateKnown = result.stateKnown !== false && financialState?.stateKnown !== false;
  const adminStateKnown = result.stateKnown === true
    && (!financialState || financialState.stateKnown === true);
  const adminCoverage = Boolean(
    mode.cloudEnabled
    && result.success !== false
    && !result.readOnly
    && !networkUnavailable
    && adminStateKnown
    && hasCompleteBusinessCashCoverage(raw, rows, ownSession, license, {
      cashStationId,
      financialStatus: stationFinancialStatus,
      stationStatusConflict: stationFinancialStatusConflict,
      stationOpenCashSession,
      actorKey: result.actor?.actorKey || result.actor?.actor_key || mode.actor?.actorKey || null
    })
  );

  return {
    cashSession: result.cashSession || result.cash_session || null,
    cashSessions: Array.isArray(result.cashSessions || result.cash_sessions)
      ? (result.cashSessions || result.cash_sessions).filter(Boolean)
      : [],
    movements: Array.isArray(result.movements) ? result.movements.filter(Boolean) : [],
    totals: result.totals || zeroTotals,
    readOnly: Boolean(result.readOnly
      || mode.authority === FINANCIAL_DATA_AUTHORITY.UNAVAILABLE
      || (mode.cloudEnabled && (!stateKnown || networkUnavailable))),
    authority: result.authority || mode.authority || null,
    authorityReason: result.authorityReason || mode.authorityReason || null,
    stateKnown,
    networkUnavailable,
    actor: result.actor || mode.actor,
    mode,
    financialStatus,
    financialCode: result.financialCode || financialState?.code || null,
    financialState,
    cashStationId,
    localStationKey: result.localStationKey || result.local_station_key || null,
    stationOpenCashSession,
    previousShiftClose: result.previousShiftClose || result.previous_shift_close || null,
    previousShiftCloseStatus: result.previousShiftCloseStatus || result.previous_shift_close_status || null,
    adminCoverage,
    adminOpenSessions: administrative,
    legacyAdminCashSessions: Array.isArray(result.legacyAdminCashSessions || result.legacy_admin_cash_sessions)
      ? (result.legacyAdminCashSessions || result.legacy_admin_cash_sessions).filter(Boolean)
      : []
  };
};

export function useCaja({ runtimeKey = null, executionScope = null } = {}) {
  const businessTimezone = useAppStore((state) => state.companyProfile?.timezone || null);
  const [cajaActual, setCajaActual] = useState(null);
  const [historialCajas, setHistorialCajas] = useState([]);
  const [movimientosCaja, setMovimientosCaja] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(null);
  const [estadoCaja, setEstadoCaja] = useState('loading');
  const [readContextState, setReadContextState] = useState(null);
  const [aperturaPendiente, setAperturaPendiente] = useState(null);
  const [totalesTurno, setTotalesTurno] = useState(zeroTotals);
  const [cashMode, setCashMode] = useState(() => cashRepository.getMode());
  const [cashActor, setCashActor] = useState(() => cashRepository.getMode().actor);
  const [adminCashSessions, setAdminCashSessions] = useState([]);
  const [legacyAdminCashSessions, setLegacyAdminCashSessions] = useState([]);
  const [legacyCashAdoptionRecoveries, setLegacyCashAdoptionRecoveries] = useState([]);
  const [isRetrying, setIsRetrying] = useState(false);

  const totalesCacheRef = useRef({ teoricoTimestamp: 0, teoricoData: null, teoricoCajaId: null, totalesTurnoKey: null });
  const verificationInFlightRef = useRef(null);
  const verificationSequenceRef = useRef(0);
  const lastAppliedSequenceRef = useRef(0);
  const lastSuccessfulSequenceRef = useRef(0);
  const legacyCashAdoptionInFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const readLifecycleRef = useRef(null);
  const actorRuntimeIdentity = useSyncExternalStore(
    actorRuntimeController.subscribe,
    getActorRuntimeIdentitySnapshot,
    getActorRuntimeIdentitySnapshot
  );
  const cashAuthorityIdentity = getCashAuthorityIdentity(cashRepository.getMode());
  const hookContext = useMemo(() => ({
    runtimeKey,
    executionScope,
    actorRuntimeIdentity,
    cashAuthorityIdentity
  }), [runtimeKey, executionScope, actorRuntimeIdentity, cashAuthorityIdentity]);
  const hookContextRef = useRef(hookContext);
  hookContextRef.current = hookContext;
  const isHookContextCurrent = useCallback(() => (
    mountedRef.current
    && hookContextRef.current === hookContext
    && getActorRuntimeIdentity(actorRuntimeController.getState()) === hookContext.actorRuntimeIdentity
    && getCashAuthorityIdentity(cashRepository.getMode()) === hookContext.cashAuthorityIdentity
  ), [hookContext]);
  const assertHookContextCurrent = useCallback(() => {
    if (!isHookContextCurrent()) {
      throw Object.assign(new Error('La sesión de Caja cambió durante la operación.'), {
        code: 'ACTOR_CONTEXT_STALE'
      });
    }
  }, [isHookContextCurrent]);
  const isHookContextApplied = useCallback(() => (
    isHookContextCurrent() && cashMode.hookContext === hookContext
  ), [cashMode.hookContext, hookContext, isHookContextCurrent]);
  const networkUnavailableRef = useRef(Boolean(cashMode.networkUnavailable));
  const lastCashStateRef = useRef({
    cashSession: null,
    cashSessions: [],
    movements: [],
    totals: zeroTotals,
    cashStationId: null,
    localStationKey: null,
    stationOpenCashSession: null,
    previousShiftClose: null,
    previousShiftCloseStatus: null,
    actor: cashActor,
    mode: cashMode,
    financialState: null
  });

  const isCloudCash = cashMode.cloudEnabled;
  const isCashAuthorityUnavailable = cashMode.authority === FINANCIAL_DATA_AUTHORITY.UNAVAILABLE;
  const isCloudCashReadOnly = Boolean(
    isCashAuthorityUnavailable
    || (cashMode.cloudEnabled
      && (cashMode.readOnly || cashMode.stateKnown === false || cashMode.networkUnavailable))
  );

  const refreshLegacyCashAdoptionRecoveries = useCallback(async () => {
    if (!isHookContextApplied()) return [];
    if (typeof cashRepository.listLegacyCashAdoptionRecoveries !== 'function') return legacyCashAdoptionRecoveries;
    try {
      const recoveries = await cashRepository.listLegacyCashAdoptionRecoveries();
      if (isHookContextApplied()) setLegacyCashAdoptionRecoveries(recoveries || []);
      return recoveries || [];
    } catch {
      return legacyCashAdoptionRecoveries;
    }
  }, [isHookContextApplied, legacyCashAdoptionRecoveries]);

  useEffect(() => {
    if (!isHookContextApplied()) return undefined;
    if (!isCloudCash) {
      setLegacyCashAdoptionRecoveries([]);
      return undefined;
    }
    if (typeof cashRepository.listLegacyCashAdoptionRecoveries !== 'function') return undefined;
    let active = true;
    cashRepository.listLegacyCashAdoptionRecoveries().then((recoveries) => {
      if (active && isHookContextApplied()) setLegacyCashAdoptionRecoveries(recoveries || []);
    }).catch(() => {});
    return () => { active = false; };
  }, [isCloudCash, cashActor?.actorKey, legacyAdminCashSessions, isHookContextApplied, hookContext]);

  const applyCashState = useCallback((rawResult = {}) => {
    if (!isHookContextCurrent()) return false;

    const result = normalizeRepositoryResult(rawResult);
    const currentMode = cashRepository.getMode();
    if (!matchesCashScope(result.mode, currentMode)) return false;
    const previous = lastCashStateRef.current.mode?.hookContext === hookContext
      && matchesCashScope(lastCashStateRef.current.mode, currentMode)
      ? lastCashStateRef.current : null;
    const isNetworkUnavailable = result.networkUnavailable;
    const displayResult = isNetworkUnavailable && previous
      ? {
        ...result,
        cashSession: result.cashSession || previous.cashSession,
        cashSessions: result.cashSessions.length > 0 ? result.cashSessions : previous.cashSessions,
        movements: result.movements.length > 0 || !previous.movements.length
          ? result.movements
          : previous.movements,
        totals: result.totals || previous.totals,
        cashStationId: result.cashStationId || previous.cashStationId,
        localStationKey: result.localStationKey || previous.localStationKey,
        stationOpenCashSession: result.stationOpenCashSession || previous.stationOpenCashSession,
        previousShiftClose: result.previousShiftClose || previous.previousShiftClose,
        previousShiftCloseStatus: result.previousShiftCloseStatus || previous.previousShiftCloseStatus,
        actor: result.actor || previous.actor,
        mode: result.mode || previous.mode
      }
      : result;
    const current = isSessionForStation(
      displayResult.cashSession,
      displayResult.cashStationId,
      displayResult.actor?.actorKey,
      displayResult.localStationKey
    )
      ? displayResult.cashSession
      : null;
    const candidateSessionMismatch = Boolean(displayResult.cashSession && !current);
    const history = (displayResult.cashSessions || [])
      .filter(Boolean)
      .filter((cashSession) => !current || cashSession.id !== current.id);
    const nextReadOnly = Boolean(
      displayResult.readOnly
      || (currentMode.cloudEnabled && candidateSessionMismatch)
      || (currentMode.cloudEnabled && (!displayResult.stateKnown || displayResult.networkUnavailable))
    );
    const financialStatus = candidateSessionMismatch
      || displayResult.financialCode === 'CASH_SESSION_STATION_MISMATCH'
      ? 'BLOCKED'
      : displayResult.financialStatus;
    const nextMode = {
      ...currentMode,
      ...(displayResult.mode || {}),
      adminCoverage: displayResult.adminCoverage,
      runtimeKey,
      hookContext,
      readOnly: nextReadOnly,
      stateKnown: displayResult.stateKnown,
      networkUnavailable: displayResult.networkUnavailable,
      financialCode: displayResult.financialCode || null
    };

    networkUnavailableRef.current = displayResult.networkUnavailable;
    lastCashStateRef.current = {
      cashSession: displayResult.cashSession,
      cashSessions: history,
      movements: displayResult.movements || [],
      totals: displayResult.totals || zeroTotals,
      cashStationId: displayResult.cashStationId,
      localStationKey: displayResult.localStationKey,
      stationOpenCashSession: displayResult.stationOpenCashSession,
      previousShiftClose: displayResult.previousShiftClose,
      previousShiftCloseStatus: displayResult.previousShiftCloseStatus,
      actor: displayResult.actor || currentMode.actor,
      mode: nextMode,
      financialState: displayResult.financialState
    };

    setReadContextState({ context: hookContext, status: 'applied', error: null });

    setCashMode(nextMode);
    setCashActor(displayResult.actor || currentMode.actor);
    setAdminCashSessions(displayResult.adminOpenSessions || []);
    setLegacyAdminCashSessions(displayResult.legacyAdminCashSessions || []);

    if (!current) {
      const previousShiftClose = currentMode.cloudEnabled ? displayResult.previousShiftClose : null;
      const referenceAvailable = currentMode.cloudEnabled
        ? hasPreviousShiftFundReference(previousShiftClose)
        : false;
      const suggestedAmount = currentMode.cloudEnabled
        ? (referenceAvailable
          ? (previousShiftClose.monto_fondo_siguiente_turno ?? previousShiftClose.next_shift_fund)
          : '0')
        : getNextOpeningSuggestion(history, displayResult.cashStationId, displayResult.localStationKey);
      setCajaActual(null);
      setMovimientosCaja([]);
      setTotalesTurno(zeroTotals);
      setAperturaPendiente({
        montoSugerido: Money.toExactString(Money.init(suggestedAmount)),
        ultimaCajaId: previousShiftClose?.id
          || history.find((cashSession) => (
            cashSession.estado === 'cerrada'
            && isSessionFromStation(cashSession, displayResult.cashStationId, displayResult.localStationKey)
          ))?.id
          || null,
        motivo: referenceAvailable || (!currentMode.cloudEnabled && history.length > 0)
          ? 'previous_close'
          : 'first_opening',
        previousShiftClose,
        previousShiftCloseStatus: displayResult.previousShiftCloseStatus || null,
        referenceAvailable,
        cashStationId: displayResult.cashStationId || null,
        localStationKey: displayResult.localStationKey || null,
        cashStationIdentityVerified: currentMode.cloudEnabled
          ? isCanonicalCashStation(displayResult.cashStationId)
          : isLocalStationKey(displayResult.localStationKey),
        readOnly: nextReadOnly,
        financialStatus,
        financialCode: displayResult.financialCode,
        stationOpenCashSession: displayResult.stationOpenCashSession
      });
      setHistorialCajas(history);
      setEstadoCaja(
        displayResult.networkUnavailable || financialStatus === 'BLOCKED'
          ? 'financial_blocked'
          : financialStatus === 'HANDOFF_REQUIRED'
          ? 'financial_handoff_required'
          : 'needs_opening'
      );
      return true;
    }

    setCajaActual(current);
    setAperturaPendiente(null);
    setMovimientosCaja(displayResult.movements || []);
    setTotalesTurno(displayResult.totals || zeroTotals);
    setHistorialCajas(history);
    setEstadoCaja(
      !displayResult.networkUnavailable && financialStatus === 'BLOCKED'
        ? 'financial_blocked'
        : !displayResult.networkUnavailable && financialStatus === 'HANDOFF_REQUIRED'
          ? 'financial_handoff_required'
          : 'open'
    );
    totalesCacheRef.current = { teoricoTimestamp: 0, teoricoData: null, teoricoCajaId: null, totalesTurnoKey: null };
    return true;
  }, [hookContext, runtimeKey, isHookContextCurrent]);

  const buildNetworkFallbackResult = useCallback(() => {
    if (!isHookContextCurrent()) return null;
    const mode = cashRepository.getMode();
    const previous = lastCashStateRef.current.mode?.hookContext === hookContext
      && matchesCashScope(lastCashStateRef.current.mode, mode)
      ? lastCashStateRef.current : {};
    return {
      success: true,
      cashSession: previous.cashSession,
      cashSessions: previous.cashSessions,
      movements: previous.movements,
      totals: previous.totals,
      cashStationId: previous.cashStationId,
      localStationKey: previous.localStationKey,
      stationOpenCashSession: previous.stationOpenCashSession,
      actor: previous.actor || mode.actor,
      mode,
      readOnly: true,
      stateKnown: false,
      networkUnavailable: true,
      financialStatus: 'BLOCKED',
      financialCode: CASH_NETWORK_UNAVAILABLE_CODE,
      financialState: {
        ...(previous.financialState || {}),
        status: 'BLOCKED',
        code: CASH_NETWORK_UNAVAILABLE_CODE,
        stateKnown: false,
        networkUnavailable: true
      },
      warning: CASH_NETWORK_UNAVAILABLE_MESSAGE
    };
  }, [hookContext, isHookContextCurrent]);

  const cargarEstadoCaja = useCallback(({ showLoading = true, force = false } = {}) => {
    const readOwner = readLifecycleRef.current;
    const isReadCurrent = () => isHookContextCurrent() && (readOwner
      ? readOwner.active && readOwner === readLifecycleRef.current
        && readOwner.context === hookContext
        && (!readOwner.route || readOwner.route.isCurrent())
      : readLifecycleRef.current === null);
    if (!isReadCurrent()) return Promise.resolve(null);
    const currentVerification = verificationInFlightRef.current;
    if (currentVerification && currentVerification.readOwner === readOwner && (!force || currentVerification.force)) {
      return currentVerification.promise;
    }

    const sequence = verificationSequenceRef.current + 1;
    verificationSequenceRef.current = sequence;
    if (force) lastAppliedSequenceRef.current = sequence;

    const verification = {
      promise: null,
      sequence,
      force,
      readOwner
    };
    const performRead = async () => {
      if (!isReadCurrent()) return null;
      setReadContextState({ context: hookContext, status: 'loading', error: null });
      if (showLoading) {
        setIsLoading(true);
        setEstadoCaja('loading');
      }
      setError(null);
      try {
        const result = await cashRepository.getCurrentCashSession({ force });
        if (!isReadCurrent()) return null;
        if (result?.success === false) {
          const loadError = new Error(result.message || 'No se pudo cargar la caja.');
          loadError.code = result.code;
          throw loadError;
        }

        const normalized = normalizeRepositoryResult(result);
        const isStale = sequence < lastAppliedSequenceRef.current
          || (normalized.networkUnavailable && lastSuccessfulSequenceRef.current > sequence);
        if (!isStale) {
          const applied = applyCashState(result);
          if (applied) {
            lastAppliedSequenceRef.current = sequence;
          } else if (isReadCurrent() && sequence >= lastAppliedSequenceRef.current) {
            const loadError = new Error('No se pudo verificar Caja con la autoridad vigente. Intenta de nuevo.');
            setError(loadError.message);
            setEstadoCaja('error');
            setReadContextState({ context: hookContext, status: 'failed', error: loadError.message });
          }
          if (applied && !normalized.networkUnavailable && normalized.stateKnown) {
            lastSuccessfulSequenceRef.current = sequence;
          }
        }
        return result;
      } catch (loadError) {
        if (!isReadCurrent()) return null;
        if (isCashNetworkUnavailableError(loadError)) {
          const networkResult = buildNetworkFallbackResult();
          if (networkResult && sequence >= lastAppliedSequenceRef.current
            && lastSuccessfulSequenceRef.current <= sequence) {
            if (applyCashState(networkResult)) lastAppliedSequenceRef.current = sequence;
          }
          return networkResult;
        }

        if (sequence >= lastAppliedSequenceRef.current) {
          Logger.error('Error al cargar estado de caja:', loadError);
          setCashMode((mode) => mode.cloudEnabled
            ? { ...mode, readOnly: true, stateKnown: false, networkUnavailable: false }
            : mode);
          setError(loadError.message || 'Error al cargar la caja.');
          setEstadoCaja('error');
          setReadContextState({
            context: hookContext,
            status: 'failed',
            error: loadError.message || 'Error al cargar la caja.'
          });
        }
        return null;
      } finally {
        if (isReadCurrent() && mountedRef.current && verificationInFlightRef.current === verification) {
          setIsLoading(false);
        }
      }
    };
    const request = readOwner?.route ? readOwner.route.runRead(performRead) : performRead();

    verification.promise = request;
    verificationInFlightRef.current = verification;
    const settleVerification = () => {
      if (verificationInFlightRef.current !== verification) return;
      verificationInFlightRef.current = null;
      if (isReadCurrent() && mountedRef.current) setIsRetrying(false);
    };
    request.then(settleVerification, settleVerification);
    return request;
  }, [applyCashState, buildNetworkFallbackResult, hookContext, isHookContextCurrent]);

  useEffect(() => {
    mountedRef.current = true;
    const owner = {
      active: true,
      context: hookContext,
      route: executionScope ? getCancellationCashRefreshRoute(executionScope) : null
    };
    readLifecycleRef.current = owner;
    return () => {
      owner.active = false;
      if (readLifecycleRef.current === owner) readLifecycleRef.current = null;
    };
  }, [hookContext, executionScope]);

  useEffect(() => {
    cargarEstadoCaja();
  }, [cargarEstadoCaja]);

  useEffect(() => {
    let refreshTimer = null;
    const scheduleRefresh = ({ allowWhenUnavailable = false } = {}) => {
      if (!isHookContextCurrent()) return;
      if (refreshTimer || (networkUnavailableRef.current && !allowWhenUnavailable)) return;
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        if (!isHookContextCurrent()) return;
        cargarEstadoCaja({ showLoading: false });
      }, 0);
    };
    const refreshOnline = () => {
      if (!isHookContextCurrent()) return;
      if (refreshTimer) {
        window.clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      cargarEstadoCaja({ showLoading: false, force: true });
    };
    const refreshOffline = () => {
      if (!isHookContextCurrent()) return;
      const mode = cashRepository.getMode();
      if (isLocalCashMode(mode) || mode.authority === FINANCIAL_DATA_AUTHORITY.UNAVAILABLE) {
        networkUnavailableRef.current = false;
        scheduleRefresh({ allowWhenUnavailable: true });
        return;
      }
      networkUnavailableRef.current = true;
      cashRepository.invalidateCashReadGenerations?.();
      const offlineSequence = verificationSequenceRef.current + 1;
      verificationSequenceRef.current = offlineSequence;
      lastAppliedSequenceRef.current = offlineSequence;
      verificationInFlightRef.current = null;
      setIsLoading(false);
      setIsRetrying(false);
      const networkResult = buildNetworkFallbackResult();
      if (networkResult) applyCashState(networkResult);
    };
    const refresh = event => {
      if (!isHookContextCurrent()) return;
      if (isCancellationCashEventForScope(event, executionScope)) scheduleRefresh();
    };
    const owner = readLifecycleRef.current;
    const cashSubscription = executionScope && owner?.context === hookContext && owner.route
      ? owner.route.subscribe(
        () => cargarEstadoCaja({ showLoading: false }),
        () => !networkUnavailableRef.current
      ) : null;
    window.addEventListener(CASH_OPENING_POLICY_EVENT, refresh);
    if (!cashSubscription) window.addEventListener('lanzo:cash-sync-updated', refresh);
    window.addEventListener('online', refreshOnline);
    window.addEventListener('offline', refreshOffline);
    window.addEventListener('storage', refresh);
    return () => {
      if (refreshTimer) window.clearTimeout(refreshTimer);
      window.removeEventListener(CASH_OPENING_POLICY_EVENT, refresh);
      cashSubscription?.unsubscribe();
      if (!cashSubscription) window.removeEventListener('lanzo:cash-sync-updated', refresh);
      window.removeEventListener('online', refreshOnline);
      window.removeEventListener('offline', refreshOffline);
      window.removeEventListener('storage', refresh);
    };
  }, [applyCashState, buildNetworkFallbackResult, cargarEstadoCaja, executionScope, hookContext, isHookContextCurrent]);

  const sincronizarEstadoCaja = useCallback(async ({ force = false } = {}) => (
    cargarEstadoCaja({ showLoading: false, force })
  ), [cargarEstadoCaja]);

  const reintentarVerificacion = useCallback(() => {
    const owner = readLifecycleRef.current;
    if (!isHookContextCurrent() || !owner?.active || owner.context !== hookContext) return Promise.resolve(null);
    setIsRetrying(true);
    return cargarEstadoCaja({ showLoading: false, force: true });
  }, [cargarEstadoCaja, hookContext, isHookContextCurrent]);

  useEffect(() => () => {
    mountedRef.current = false;
  }, []);

  const ensureMutableCloudCash = useCallback(() => {
    if (!isHookContextApplied()) return false;
    const mode = cashRepository.getMode();
    setCashActor(mode.actor);
    if (mode.authority === FINANCIAL_DATA_AUTHORITY.UNAVAILABLE) {
      showMessageModal(
        'No se pudo acreditar si Caja debe operar en modo Local o Cloud. No se registró ninguna operación.',
        null,
        { type: 'warning' }
      );
      return false;
    }
    const verificationUnknown = mode.cloudEnabled && (
      !mode.online
      || !matchesCashScope(mode, cashMode)
      || cashMode.readOnly
      || cashMode.stateKnown === false
      || cashMode.networkUnavailable
    );
    if (verificationUnknown) {
      showMessageModal(
        !mode.online || cashMode.networkUnavailable
          ? CASH_NETWORK_UNAVAILABLE_MESSAGE
          : CASH_CLOUD_OFFLINE_MESSAGE,
        null,
        { type: 'warning' }
      );
      return false;
    }
    return true;
  }, [cashMode, isHookContextApplied]);

  const calcularTotalTeorico = useCallback(async (forceRefresh = false) => {
    if (!isHookContextApplied()) return null;
    if (!cajaActual) return '0';

    const now = Date.now();
    const totalsKey = [
      totalesTurno.ventasContado,
      totalesTurno.abonosFiado,
      cajaActual.ventas_efectivo,
      cajaActual.abonos_fiado,
      cajaActual.entradas_efectivo,
      cajaActual.salidas_efectivo,
      cajaActual.expected_cash_total,
      cajaActual.total_teorico_cloud,
      cajaActual.expectedCashStatus
    ].join('_');

    if (!forceRefresh
      && totalesCacheRef.current.teoricoData
      && totalesCacheRef.current.teoricoCajaId === cajaActual.id
      && totalesCacheRef.current.totalesTurnoKey === totalsKey
      && (now - totalesCacheRef.current.teoricoTimestamp) < CACHE_TTL_MS) {
      return totalesCacheRef.current.teoricoData;
    }

    // En cloud, Supabase es la fuente oficial de totales de caja.
    const result = resolveCashSessionAmounts(cajaActual, totalesTurno, { isCloudCash }).totalTeorico;

    totalesCacheRef.current = {
      teoricoTimestamp: now,
      teoricoData: result,
      teoricoCajaId: cajaActual.id,
      totalesTurnoKey: totalsKey
    };

    return result;
  }, [cajaActual, isCloudCash, totalesTurno, isHookContextApplied]);

  const abrirCaja = useCallback(async (openingInput = {}) => {
    if (!isHookContextCurrent()) return false;
    if (!ensureMutableCloudCash()) return false;

    try {
      const mode = cashRepository.getMode();
      const suggestedAmount = aperturaPendiente?.montoSugerido || '0';
      const openingPayload = {
        ...openingInput,
        responsable: mode.actor.isStaff
          ? mode.actor.responsibleName
          : (openingInput.responsable || mode.actor.responsibleName || 'Administrador')
      };

      const openingData = buildManualOpeningData(openingPayload, suggestedAmount);
      const response = await cashRepository.openCashSession(openingData);
      if (!isHookContextCurrent()) return response?.success === true;

      if (response?.success === false) {
        showMessageModal(response.message || 'No se pudo abrir la caja.', null, { type: 'error' });
        await sincronizarEstadoCaja();
        return false;
      }

      await sincronizarEstadoCaja();
      if (!isHookContextCurrent()) return response?.success !== false;
      return true;
    } catch (openError) {
      if (!isHookContextCurrent()) return false;
      Logger.error('Error abriendo caja:', openError);
      showMessageModal(openError.message || 'No se pudo abrir la caja.', null, { type: 'error' });
      await sincronizarEstadoCaja();
      return false;
    }
  }, [aperturaPendiente, ensureMutableCloudCash, isHookContextCurrent, sincronizarEstadoCaja]);

  const asegurarCajaAbierta = useCallback(async ({ requireExplicitOpening = false } = {}) => {
    assertHookContextCurrent();
    const mode = cashRepository.getMode();
    setCashMode(mode);
    setCashActor(mode.actor);

    if (mode.authority === FINANCIAL_DATA_AUTHORITY.UNAVAILABLE) {
      throw createCashFinancialGateError(
        'CASH_AUTHORITY_UNAVAILABLE',
        'No se pudo acreditar si Caja debe operar en modo Local o Cloud. No se puede continuar con el cobro.'
      );
    }

    if (mode.cloudEnabled) {
      if (!mode.online) {
        throw createCloudCashOfflineError();
      }

      const result = await cashRepository.getCurrentCashSession({ force: true });
      assertHookContextCurrent();

      if (result?.success === false) {
        const error = new Error(result.message || 'No se pudo verificar la caja cloud.');
        error.code = result.code || 'CASH_CURRENT_FAILED';
        throw error;
      }

      if (result?.networkUnavailable || result?.stateKnown === false) {
        throw createCloudCashOfflineError({ networkUnavailable: Boolean(result.networkUnavailable) });
      }

      if (result?.readOnly) {
        throw createCloudCashOfflineError();
      }

      if (result?.financialStatus === 'HANDOFF_REQUIRED' || result?.financialCode === 'CASH_HANDOFF_REQUIRED') {
        throw createCashFinancialGateError(
          'CASH_HANDOFF_REQUIRED',
          'La caja anterior sigue abierta. Requiere cierre y reconciliación explícitos antes de cobrar.'
        );
      }
      if (result?.financialStatus === 'BLOCKED' || result?.financialCode === 'CASH_HANDOFF_REQUIRES_ONLINE') {
        throw createCashFinancialGateError(
          result.financialCode || 'CASH_HANDOFF_REQUIRES_ONLINE',
          'No se puede verificar la estación financiera. Conéctate para resolver el estado de caja.'
        );
      }

      applyCashState(result);

      const current = result.cashSession || result.cash_session || null;
      if (isSessionForStation(
        current,
        result.cashStationId,
        mode.actor.actorKey,
        result.localStationKey
      )) return current;

      if (isOpenCashSession(current)) {
        if (!isSessionFromStation(current, result.cashStationId, result.localStationKey)) {
          throw createCashFinancialGateError(
            'CASH_SESSION_STATION_MISMATCH',
            'La caja abierta pertenece a otra estación. Verifica la sesión de esta terminal antes de cobrar.'
          );
        }
        throw createCashFinancialGateError(
          'CASH_SESSION_ACTOR_MISMATCH',
          'La caja está abierta con otro operador. Cambia a una sesión autorizada para esta estación.'
        );
      }

      throw createCajaNeedsOpeningError();
    }

    const localState = await cashRepository.getCurrentCashSession({ force: true });
    assertHookContextCurrent();
    if (localState?.success === false) {
      const error = new Error(localState.message || 'No se pudo verificar la caja local.');
      error.code = localState.code || 'CASH_CURRENT_FAILED';
      throw error;
    }
    if (localState?.financialStatus === 'HANDOFF_REQUIRED' || localState?.financialCode === 'CASH_HANDOFF_REQUIRED') {
      throw createCashFinancialGateError(
        'CASH_HANDOFF_REQUIRED',
        'La caja anterior sigue abierta y requiere reconciliación.'
      );
    }
    if (localState?.financialStatus === 'BLOCKED') {
      throw createCashFinancialGateError(
        localState.financialCode || 'CASH_STATION_UNRESOLVED',
        'No se puede determinar de forma segura la estación financiera.'
      );
    }

    const localCurrent = localState?.cashSession || localState?.cash_session || null;
    if (isSessionForStation(
      localCurrent,
      localState?.cashStationId,
      mode.actor.actorKey,
      localState?.localStationKey
    )) {
      applyCashState(localState);
      return localCurrent;
    }
    applyCashState(localState);

    if (isOpenCashSession(localCurrent)) {
      if (!isSessionFromStation(localCurrent, localState?.cashStationId, localState?.localStationKey)) {
        throw createCashFinancialGateError(
          'CASH_SESSION_STATION_MISMATCH',
          'La caja abierta pertenece a otra estación. Verifica la sesión de esta terminal antes de cobrar.'
        );
      }
      throw createCashFinancialGateError(
        'CASH_SESSION_ACTOR_MISMATCH',
        'La caja está abierta con otro operador. Cambia a una sesión autorizada para esta estación.'
      );
    }

    if (requireExplicitOpening) {
      throw createCajaNeedsOpeningError('La caja de esta estación requiere apertura manual. Confirma el fondo inicial.');
    }

    if (getCashOpeningPolicy() !== CASH_OPENING_POLICY.AUTOMATIC) {
      throw createCajaNeedsOpeningError('La caja requiere apertura manual. Confirma el fondo, el conteo y el empleado responsable.');
    }

    const suggestedAmount = aperturaPendiente?.montoSugerido || '0';
    const suggestedAmountSafe = Money.init(suggestedAmount);

    if (suggestedAmountSafe.gt(0)) {
      const formattedAmount = Money.toNumber(suggestedAmountSafe).toFixed(2);
      const confirmed = await showConfirmModal(
        `La caja se abrirá automáticamente con $${formattedAmount} según el cierre anterior.\n\nSi no tienes ese efectivo físico en caja, cancela y cambia a apertura manual.`,
        {
          title: 'Confirmar fondo heredado',
          confirmButtonText: 'Sí, abrir con ese fondo',
          cancelButtonText: 'No, abrir manualmente'
        }
      );
      assertHookContextCurrent();

      if (!confirmed) {
        switchCashOpeningToManual();
        showMessageModal('Cambiamos la caja a apertura manual para que confirmes el efectivo real.', null, { type: 'warning' });
        await sincronizarEstadoCaja();
        assertHookContextCurrent();
        throw createCajaNeedsOpeningError('La caja requiere apertura manual. Confirma el fondo, el conteo y el empleado responsable.');
      }
    }

    const autoOpening = buildAutomaticOpeningData(suggestedAmount, 'operation_requires_cash');
    const response = await cashRepository.openCashSession(autoOpening);
    assertHookContextCurrent();
    await sincronizarEstadoCaja();
    assertHookContextCurrent();
    if (response?.success === false) throw new Error(response.message || 'No se pudo abrir caja automaticamente.');
    return response.cashSession || null;
  }, [aperturaPendiente, applyCashState, assertHookContextCurrent, sincronizarEstadoCaja]);

  const registrarMovimiento = useCallback(async (tipo, monto, concepto, { idempotencyKey = null } = {}) => {
    if (!isHookContextCurrent()) return { success: false, code: 'ACTOR_CONTEXT_STALE', definitive: true };
    if (!cajaActual) {
      return { success: false, definitive: true, code: 'CASH_SESSION_REQUIRED', message: 'No hay una caja activa para registrar movimientos.' };
    }
    if (!ensureMutableCloudCash()) {
      const mode = cashRepository.getMode();
      return mode.authority === FINANCIAL_DATA_AUTHORITY.UNAVAILABLE
        ? {
          success: false,
          definitive: true,
          code: 'CASH_AUTHORITY_UNAVAILABLE',
          message: 'No se pudo acreditar si Caja debe operar en modo Local o Cloud. No se registró el movimiento.'
        }
        : { success: false, definitive: true, code: 'CLOUD_CASH_READ_ONLY', message: CASH_CLOUD_OFFLINE_MESSAGE };
    }

    const tiposPermitidos = Object.values(MOVIMIENTO_TIPOS);
    if (!tiposPermitidos.includes(tipo)) {
      return { success: false, definitive: true, code: 'CASH_MOVEMENT_TYPE_INVALID', message: 'Tipo de movimiento no permitido.' };
    }

    const montoSafe = Money.init(monto);
    if (montoSafe.lte(0)) {
      return { success: false, definitive: true, code: 'CASH_MOVEMENT_AMOUNT_INVALID', message: 'El monto debe ser mayor a 0.' };
    }

    const conceptoLimpio = String(concepto || '').trim();
    if (!conceptoLimpio) {
      return { success: false, definitive: true, code: 'CASH_MOVEMENT_CONCEPT_REQUIRED', message: 'El concepto es obligatorio.' };
    }

    if (isLocalCashMode(cashRepository.getMode())) {
      const isExit = tipo === MOVIMIENTO_TIPOS.SALIDA || tipo === MOVIMIENTO_TIPOS.AJUSTE_SALIDA;
      if (isExit) {
        const totalActualSafe = Money.init(await calcularTotalTeorico(true));
        if (!isHookContextCurrent()) return { success: false, code: 'ACTOR_CONTEXT_STALE', definitive: true };
        const postExitSafe = Money.subtract(totalActualSafe, montoSafe);
        if (postExitSafe.lt(0)) {
          return {
            success: false,
            definitive: true,
            code: 'CASH_BALANCE_INSUFFICIENT',
            message: `Operación bloqueada: la salida dejaría la caja en $${Money.toNumber(postExitSafe).toFixed(2)}. No hay fondos suficientes.`
          };
        }
      }
    }

    try {
      assertHookContextCurrent();
      const response = await cashRepository.registerMovement({
        cashSessionId: cajaActual.id,
        type: tipo,
        amount: Money.toExactString(montoSafe),
        concept: conceptoLimpio,
        idempotencyKey
      });
      if (!isHookContextCurrent()) return { ...response, success: response?.success === true, contextStale: true };

      if (response?.success === false) {
        const operationError = response.error || response.response?.error || null;
        const ambiguous = Boolean(
          response.isFinancialOperationAmbiguous
          || response.financialStatus === 'PENDING_RECEIPT'
          || operationError?.isFinancialOperationAmbiguous
          || operationError?.financialStatus === 'PENDING_RECEIPT'
        );
        if (!ambiguous) {
          try {
            await sincronizarEstadoCaja();
          } catch (syncError) {
            Logger.warn('No se pudo actualizar la vista después del rechazo definitivo del movimiento.', syncError);
          }
        }
        return {
          ...response,
          definitive: !ambiguous && (
            response.definitive === true
            || response.response?.success === false
            || isLocalCashMode(cashRepository.getMode())
          ),
          error: operationError,
          isFinancialOperationAmbiguous: ambiguous,
          financialIdempotencyKey: response.financialIdempotencyKey || response.idempotencyKey || idempotencyKey
        };
      }

      if (response?.syncPending) {
        return { ...response, success: true };
      }

      try {
        const syncResult = await sincronizarEstadoCaja({ force: true });
        const normalizedSync = syncResult ? normalizeRepositoryResult(syncResult) : null;
        if (!normalizedSync
          || syncResult.success !== true
          || syncResult.stateKnown !== true
          || normalizedSync.stateKnown === false
          || normalizedSync.networkUnavailable
          || normalizedSync.readOnly
          || normalizedSync.cashSession?.id !== cajaActual.id) {
          return {
            ...response,
            success: true,
            refreshPending: true,
            refreshErrorCode: normalizedSync?.financialCode || syncResult?.code || 'CASH_STATE_UNVERIFIED',
            financialIdempotencyKey: response?.financialIdempotencyKey || response?.idempotencyKey || idempotencyKey
          };
        }
      } catch (syncError) {
        Logger.warn('El movimiento fue confirmado, pero no se pudo actualizar la vista de Caja.', syncError);
        return {
          ...response,
          success: true,
          refreshPending: true,
          refreshErrorCode: syncError?.code || 'CASH_SYNC_FAILED',
          financialIdempotencyKey: response?.financialIdempotencyKey || response?.idempotencyKey || idempotencyKey
        };
      }
      return { ...response, success: true };
    } catch (movementError) {
      if (!isHookContextCurrent()) {
        return {
          success: movementError?.financialStatus === 'COMPLETED' || movementError?.confirmed === true,
          contextStale: true,
          financialIntentId: movementError?.financialIntentId || null,
          financialIdempotencyKey: movementError?.financialIdempotencyKey || movementError?.idempotencyKey || idempotencyKey
        };
      }
      Logger.error('Error registrando movimiento de caja', movementError);
      const ambiguous = Boolean(
        movementError?.isFinancialOperationAmbiguous
        || movementError?.financialStatus === 'PENDING_RECEIPT'
      );
      if (!ambiguous) {
        try {
          await sincronizarEstadoCaja({ force: true });
        } catch (syncError) {
          Logger.warn('No se pudo actualizar la vista después del error definitivo del movimiento.', syncError);
        }
      }
      return {
        success: false,
        code: movementError?.code || 'CASH_MOVEMENT_FAILED',
        message: movementError?.message || 'Error al registrar el movimiento de caja.',
        error: movementError,
        isFinancialOperationAmbiguous: ambiguous,
        financialStatus: movementError?.financialStatus || null,
        financialIntentId: movementError?.financialIntentId || null,
        financialIdempotencyKey: movementError?.financialIdempotencyKey || movementError?.idempotencyKey || idempotencyKey,
        definitive: movementError?.definitive === true || isLocalCashMode(cashRepository.getMode())
      };
    }
  }, [cajaActual, calcularTotalTeorico, ensureMutableCloudCash, isHookContextCurrent, assertHookContextCurrent, sincronizarEstadoCaja]);

  const ajustarMontoInicial = useCallback(async (nuevoMonto, motivo = '') => {
    if (!isHookContextCurrent()) return false;
    if (!cajaActual) return false;
    if (!ensureMutableCloudCash()) return false;

    const motivoLimpio = String(motivo || '').trim();
    if (!motivoLimpio) {
      showMessageModal('Error: Indica el motivo del ajuste de fondo inicial.');
      return false;
    }

    try {
      assertHookContextCurrent();
      const response = await cashRepository.adjustInitialFund({
        cashSessionId: cajaActual.id,
        newAmount: nuevoMonto,
        reason: motivoLimpio,
        expectedVersion: cajaActual.serverVersion || null
      });
      if (!isHookContextCurrent()) return response?.success === true;

      if (response?.success === false) {
        showMessageModal(response.message || 'No se pudo ajustar el fondo inicial.', null, { type: 'error' });
        return false;
      }

      showMessageModal(response.noChange ? 'El fondo inicial ya tenia ese monto.' : 'Fondo inicial ajustado.');
      await sincronizarEstadoCaja();
      return true;
    } catch (adjustError) {
      if (!isHookContextCurrent()) return false;
      Logger.error('Error ajustando monto inicial', adjustError);
      showMessageModal(adjustError.message || 'No se pudo ajustar el fondo inicial.', null, { type: 'error' });
      await sincronizarEstadoCaja();
      return false;
    }
  }, [cajaActual, ensureMutableCloudCash, isHookContextCurrent, assertHookContextCurrent, sincronizarEstadoCaja]);

  const realizarAuditoriaYCerrar = useCallback(async (montoFisicoTotal, montoFondoSiguienteTurno, comentarios = '') => {
    if (!isHookContextCurrent()) return { success: false, code: 'ACTOR_CONTEXT_STALE' };
    if (!cajaActual) return { success: false, error: new Error('No hay caja activa.') };
    if (!ensureMutableCloudCash()) return { success: false, error: new Error(CASH_CLOUD_OFFLINE_MESSAGE) };

    let closeConfirmed = false;
    let confirmedCashSession = null;
    let confirmedSummary = null;
    let confirmedDifference = null;
    let syncPending = false;
    let syncErrorCode = null;
    try {
      const montoFisicoSafe = Money.init(montoFisicoTotal);
      const fondoSiguienteSafe = Money.init(montoFondoSiguienteTurno);
      const rawTotalTeoricoBeforeClose = await calcularTotalTeorico(true);
      assertHookContextCurrent();
      let totalTeoricoBeforeClose = null;
      if (rawTotalTeoricoBeforeClose !== null
        && rawTotalTeoricoBeforeClose !== undefined
        && rawTotalTeoricoBeforeClose !== '') {
        try {
          totalTeoricoBeforeClose = Money.init(rawTotalTeoricoBeforeClose);
        } catch {
          if (!isCloudCash) throw new Error('El total teórico local no es válido.');
        }
      }

      if (isCloudCash && totalTeoricoBeforeClose === null) {
        const error = new Error('No hay un efectivo esperado verificable para cerrar Caja.');
        error.code = 'CASH_EXPECTED_AMOUNT_UNAVAILABLE';
        return {
          success: false,
          definitive: true,
          code: error.code,
          message: error.message,
          error
        };
      }

      if (montoFisicoSafe.lt(0) || fondoSiguienteSafe.lt(0)) {
        return { success: false, error: new Error('Los montos de auditoria no pueden ser negativos.') };
      }
      if (fondoSiguienteSafe.gt(montoFisicoSafe)) {
        return { success: false, error: new Error('El fondo del siguiente turno no puede ser mayor al dinero fisico contado.') };
      }

      const mode = cashRepository.getMode();
      assertHookContextCurrent();
      const response = await cashRepository.closeCashSession({
        cashSessionId: cajaActual.id,
        countedAmount: Money.toExactString(montoFisicoSafe),
        nextShiftFund: Money.toExactString(fondoSiguienteSafe),
        comments: comentarios,
        expectedVersion: cajaActual.serverVersion || null
      });
      if (!isHookContextCurrent()) {
        return response?.success === true
          ? { success: true, cashSessionId: cajaActual.id, contextStale: true, syncPending: true }
          : { success: false, code: 'ACTOR_CONTEXT_STALE' };
      }

      if (response?.success !== true) {
        return { success: false, error: new Error(response?.message || 'No se pudo confirmar el cierre de caja.') };
      }

      closeConfirmed = true;
      confirmedCashSession = response.cashSession || response.cash_session || null;

      const toExactOrNull = (value) => {
        if (value === null || value === undefined || value === '') return null;
        try {
          return Money.toExactString(Money.init(value));
        } catch {
          return null;
        }
      };

      let responseAmounts = null;
      if (isCloudCash && confirmedCashSession) {
        try {
          responseAmounts = resolveCashSessionAmounts(confirmedCashSession, totalesTurno, { isCloudCash: true });
        } catch (amountError) {
          Logger.warn('El corte quedó confirmado; no se pudo leer el snapshot financiero devuelto.', amountError);
        }
      }
      const responseExpectedCash = responseAmounts?.source === 'cloud_conflict'
        ? null
        : toExactOrNull(responseAmounts?.totalTeorico);
      const theoreticalForSummary = responseAmounts?.source === 'cloud_conflict'
        ? null
        : responseExpectedCash ?? toExactOrNull(totalTeoricoBeforeClose);
      const rawDifference = response.diferencia
        ?? confirmedCashSession?.diferencia
        ?? confirmedCashSession?.cash_difference;
      const recordedDifference = toExactOrNull(rawDifference);
      const hasRecordedDifference = rawDifference !== null && rawDifference !== undefined && rawDifference !== '';
      confirmedDifference = hasRecordedDifference
        ? recordedDifference
        : theoreticalForSummary !== null
          ? toExactOrNull(Money.subtract(montoFisicoSafe, theoreticalForSummary))
          : null;

      confirmedSummary = {
        cashSessionId: cajaActual.id,
        responsable: cajaActual.responsable_apertura
          || cajaActual.responsibleName
          || cajaActual.responsible_name
          || 'Responsable no disponible',
        estacion: getCashSessionStationLabel(cajaActual),
        fondoInicial: cajaActual.monto_inicial ?? cajaActual.opening_amount ?? null,
        teorico: theoreticalForSummary,
        contado: Money.toExactString(montoFisicoSafe),
        diferencia: confirmedDifference,
        fondoSiguiente: Money.toExactString(fondoSiguienteSafe),
        comentarios: String(comentarios || '').trim()
      };

      if (isLocalCashMode(mode) && getCashOpeningPolicy() === CASH_OPENING_POLICY.AUTOMATIC && fondoSiguienteSafe.eq(0)) {
        try {
          const opening = buildAutomaticOpeningData(Money.toExactString(fondoSiguienteSafe), 'cash_close');
          await cashRepository.openCashSession(opening);
        } catch (autoOpenError) {
          Logger.error('La caja se cerro, pero fallo la autoapertura configurada', autoOpenError);
        }
      }

      try {
        const syncResult = await sincronizarEstadoCaja();
        syncPending = !isHookContextCurrent()
          || !syncResult
          || syncResult.success === false
          || syncResult.networkUnavailable === true
          || syncResult.stateKnown === false;
        if (syncPending) syncErrorCode = syncResult?.code || 'CASH_SYNC_PENDING';
      } catch (syncError) {
        syncPending = true;
        syncErrorCode = syncError?.code || 'CASH_SYNC_PENDING';
        Logger.warn('El corte fue confirmado, pero la actualización de Caja quedó pendiente.', syncError);
      }

      return {
        success: true,
        cashSessionId: cajaActual.id,
        cashSession: confirmedCashSession,
        diferencia: confirmedDifference,
        summary: confirmedSummary,
        syncPending,
        syncErrorCode
      };
    } catch (auditError) {
      if (closeConfirmed) {
        Logger.warn('El cierre quedó confirmado; falló una tarea posterior de actualización.', auditError);
        return {
          success: true,
          cashSessionId: cajaActual.id,
          cashSession: confirmedCashSession,
          diferencia: confirmedDifference,
          summary: confirmedSummary,
          syncPending: true,
          syncErrorCode: auditError?.code || 'CASH_SYNC_PENDING'
        };
      }
      if (!isHookContextCurrent()) return { success: false, code: 'ACTOR_CONTEXT_STALE' };
      Logger.error('Error en cierre de caja', auditError);
      return { success: false, error: auditError };
    }
  }, [cajaActual, calcularTotalTeorico, ensureMutableCloudCash, isCloudCash, isHookContextCurrent, assertHookContextCurrent, sincronizarEstadoCaja, totalesTurno]);

  const registrarAjusteCaja = useCallback(async (montoFisicoReal, comentario, { idempotencyKey = null } = {}) => {
    if (!isHookContextApplied()) {
      return { success: false, definitive: true, code: 'ACTOR_CONTEXT_STALE' };
    }
    if (!cajaActual) {
      const error = new Error('No hay caja activa para ajustar.');
      error.code = 'CASH_SESSION_REQUIRED';
      return { success: false, definitive: true, code: error.code, error };
    }

    const comentarioLimpio = String(comentario || '').trim();

    try {
      const montoFisicoRealSafe = Money.init(montoFisicoReal);
      if (montoFisicoRealSafe.lt(0)) {
        showMessageModal('El monto fisico no puede ser negativo.');
        const error = new Error('Monto fisico invalido.');
        error.code = 'CASH_ADJUSTMENT_AMOUNT_INVALID';
        return { success: false, definitive: true, code: error.code, error };
      }

      const rawTotalTeorico = await calcularTotalTeorico(true);
      if (!isHookContextApplied()) {
        return { success: false, definitive: true, code: 'ACTOR_CONTEXT_STALE' };
      }
      if (rawTotalTeorico === null || rawTotalTeorico === undefined || rawTotalTeorico === '') {
        const error = new Error('No hay un efectivo esperado verificable para calcular el ajuste.');
        error.code = 'CASH_EXPECTED_AMOUNT_UNAVAILABLE';
        return { success: false, definitive: true, code: error.code, error, message: error.message };
      }
      const totalTeoricoSafe = Money.init(rawTotalTeorico);
      const diferenciaSafe = Money.subtract(montoFisicoRealSafe, totalTeoricoSafe);
      if (diferenciaSafe.eq(0)) {
        return { success: true, noChange: true, diferencia: Money.toExactString(diferenciaSafe) };
      }

      if (!comentarioLimpio) {
        showMessageModal('El comentario es obligatorio para registrar ajustes.');
        const error = new Error('Comentario obligatorio.');
        error.code = 'CASH_ADJUSTMENT_COMMENT_REQUIRED';
        return { success: false, definitive: true, code: error.code, error };
      }

      const tipoAjuste = diferenciaSafe.gt(0) ? MOVIMIENTO_TIPOS.AJUSTE_ENTRADA : MOVIMIENTO_TIPOS.AJUSTE_SALIDA;
      const montoAjusteSafe = diferenciaSafe.gt(0) ? diferenciaSafe : diferenciaSafe.abs();
      const registrado = await registrarMovimiento(
        tipoAjuste,
        Money.toExactString(montoAjusteSafe),
        comentarioLimpio,
        { idempotencyKey }
      );

      if (!registrado?.success) {
        return {
          ...registrado,
          success: false,
          error: registrado?.error || new Error(registrado?.message || 'No se pudo registrar el ajuste en caja.')
        };
      }

      return {
        ...registrado,
        success: true,
        noChange: false,
        tipo: tipoAjuste,
        diferencia: Money.toExactString(diferenciaSafe),
        monto_ajuste: Money.toExactString(montoAjusteSafe)
      };
    } catch (adjustError) {
      if (!isHookContextCurrent()) {
        return { success: false, definitive: true, code: 'ACTOR_CONTEXT_STALE' };
      }
      Logger.error('Error registrando ajuste de caja', adjustError);
      return {
        success: false,
        definitive: true,
        code: adjustError?.code || 'CASH_ADJUSTMENT_PREPARATION_FAILED',
        error: adjustError
      };
    }
  }, [cajaActual, calcularTotalTeorico, isHookContextApplied, isHookContextCurrent, registrarMovimiento]);

  const obtenerResumenEstadistico = useCallback(async () => {
    if (!isHookContextApplied()) return null;
    if (!cajaActual) return null;

    const amounts = resolveCashSessionAmounts(cajaActual, totalesTurno, { isCloudCash });
    const commercialTicket = isCloudCash
      ? (cashMode.stateKnown !== false && !cashMode.networkUnavailable
        ? commercialTicketSummaryFromAggregate(cajaActual.sales_total, cajaActual.sales_count)
        : { status: 'unavailable', saleCount: null, totalAmount: null, averageAmount: null })
      : (totalesTurno?.commercialTicket || { status: 'unavailable', saleCount: null, totalAmount: null, averageAmount: null });
    const reconciliation = amounts.reconciliation || null;
    const totalTeorico = amounts.totalTeorico === null || amounts.totalTeorico === undefined
      ? null
      : Money.init(amounts.totalTeorico);
    const elapsedMs = Date.now() - new Date(cajaActual.fecha_apertura).getTime();
    const elapsedHours = Math.max(elapsedMs / (1000 * 60 * 60), 0.01);
    const totalIngresos = Money.add(
      Money.init(amounts.fondoInicial),
      Money.add(
        Money.init(amounts.ventasContado),
        Money.add(Money.init(amounts.abonosFiado), Money.init(amounts.entradasEfectivo))
      )
    );
    const totalSalidas = Money.init(amounts.salidasEfectivo);

    return {
      fechaApertura: cajaActual.fecha_apertura,
      tiempoTranscurrido: {
        milisegundos: elapsedMs,
        horas: (elapsedMs / (1000 * 60 * 60)).toFixed(2),
        minutos: Math.floor(elapsedMs / (1000 * 60))
      },
      totalTeorico: totalTeorico ? Money.toExactString(totalTeorico) : null,
      expectedCashStatus: amounts.expectedCashStatus || 'projected',
      expectedCashSource: amounts.source || 'local_projection',
      totalIngresos: Money.toExactString(totalIngresos),
      totalSalidas: Money.toExactString(totalSalidas),
      flujoNeto: Money.toExactString(Money.subtract(totalIngresos, totalSalidas)),
      fondoInicial: amounts.fondoInicial,
      ventasContado: amounts.ventasContado,
      abonosFiado: amounts.abonosFiado,
      entradasExtras: amounts.entradasEfectivo,
      reconciliation,
      ventasPorHora: Money.toExactString(Money.divide(Money.init(amounts.ventasContado), elapsedHours)),
      ticketPromedio: commercialTicket,
      ticketPromedioEstimado: commercialTicket.status === 'available' ? commercialTicket.averageAmount : null,
      totalMovimientos: movimientosCaja.length,
      movimientosEntrada: movimientosCaja.filter((m) => ['entrada', 'ajuste_entrada'].includes(m.tipo)).length,
      movimientosSalida: movimientosCaja.filter((m) => ['salida', 'ajuste_salida'].includes(m.tipo)).length,
      alertas: {
        excesoLiquidez: totalTeorico ? totalTeorico.gt(CAJA_CONFIG.MAX_CASH_THRESHOLD) : null,
        salidasSignificativas: Money.init(amounts.salidasEfectivo).gt(Money.multiply(totalIngresos, 0.3))
      }
    };
  }, [cajaActual, cashMode.networkUnavailable, cashMode.stateKnown, isCloudCash, isHookContextApplied, movimientosCaja, totalesTurno]);

  const exportarReporteCajaCSV = useCallback(async () => {
    if (!isHookContextApplied()) return { success: false, error: 'ACTOR_CONTEXT_STALE' };
    if (!cajaActual) return { success: false, error: 'No hay caja activa para exportar' };

    try {
      const resumen = await obtenerResumenEstadistico();
      if (!isHookContextApplied() || !resumen) return { success: false, error: 'ACTOR_CONTEXT_STALE' };
      const totalTeoricoLabel = resumen.totalTeorico === null || resumen.totalTeorico === undefined
        ? resumen.expectedCashStatus === 'conflicting' ? 'Dato contradictorio' : 'Dato no disponible'
        : formatCashReportAmount(resumen.totalTeorico);
      const headers = ['Concepto', 'Valor', 'Tipo', 'Notas', 'Origen', 'Tipo de referencia', 'ID de referencia', 'ID de apartado', 'ID de pago', 'Estado financiero'];
      const reconciliation = resumen.reconciliation || {};
      const hasLocalReconciliation = !isCloudCash && Boolean(resumen.reconciliation);
      // Cloud aggregate amounts must come from the same session, not Local projections
      // that intentionally default absent values to zero for operational calculations.
      const reportAmount = (localKey, cloudKey, projectedValue) => isCloudCash
        ? (cashMode.stateKnown === false || cashMode.networkUnavailable
          ? 'No disponible' : formatCloudCashReportAmount(cajaActual, localKey, cloudKey))
        : formatCashReportAmount(projectedValue);
      const sourceLabels = {
        cloud_aggregate: 'Agregado Cloud',
        cloud_conflict: 'Agregado Cloud',
        cloud_unavailable: 'Agregado Cloud',
        local_reconciliation: 'Conciliación Local',
        local_projection: 'Proyección Local'
      };
      const sourceLabel = sourceLabels[resumen.expectedCashSource] || 'No disponible';
      const verificationLabel = resumen.expectedCashStatus === 'confirmed'
        ? 'Confirmado por Cloud'
        : resumen.expectedCashStatus === 'conflicting'
          ? 'Dato contradictorio'
          : resumen.expectedCashStatus === 'unavailable'
            ? 'No disponible'
            : 'Proyección Local';
      const rows = [];
      const addRow = (values, untrustedColumns = []) => rows.push({ values, untrustedColumns });
      addRow(['Tipo de reporte', 'Turno activo', 'info', 'Este archivo resume la sesión abierta; no es un comprobante de corte.']);
      addRow(['Tipo de Caja', isCloudCash ? 'Cloud' : 'Local', 'info', '']);
      addRow(['Estado del turno', cajaActual.estado || cajaActual.status || 'No disponible', 'info', '']);
      addRow(['Procedencia del efectivo esperado', sourceLabel, 'info', '']);
      addRow(['Estado del efectivo esperado', verificationLabel, 'info', '']);
      addRow(['Fecha Apertura', formatBusinessInstant(cajaActual.fecha_apertura || cajaActual.opened_at, businessTimezone) || 'No disponible', 'info', '']);
      addRow(['Responsable', cajaActual.responsable_apertura || cajaActual.responsibleName || cajaActual.responsible_name || 'Responsable no disponible', 'info', '', '', '', '', '', '', ''], [1]);
      addRow(['Total Teórico Caja', totalTeoricoLabel, 'total', '']);
      addRow(['Fondo Inicial', reportAmount('monto_inicial', 'opening_amount', resumen.fondoInicial), 'ingreso', '']);
      addRow([
        'Ventas directas en efectivo',
        reportAmount('ventas_efectivo', 'cash_sales_total', reconciliation.directCashSales ?? resumen.ventasContado),
        'ingreso', '', '', '', '', '', '', 'reconocida'
      ]);
      addRow([
        'Apartados entregados',
        hasLocalReconciliation ? formatCashReportAmount(reconciliation.layawayCompletedRevenue) : 'No disponible',
        'venta reconocida',
        hasLocalReconciliation ? '' : 'Este turno no tiene un desglose de conciliación Local.',
        'layaway_conversion', 'layaway', '', '', '', hasLocalReconciliation ? 'reconocida' : 'no disponible'
      ]);
      addRow([
        'Anticipos pendientes',
        hasLocalReconciliation ? formatCashReportAmount(reconciliation.layawayPendingAdvances) : 'No disponible',
        'anticipo',
        hasLocalReconciliation ? '' : 'Este turno no tiene un desglose de conciliación Local.',
        'layaway_payment', 'layaway', '', '', '', hasLocalReconciliation ? 'pendiente de reconocer' : 'no disponible'
      ]);
      addRow([
        'Cobros de fiado',
        reportAmount('abonos_fiado', 'customer_payments_total', reconciliation.customerCreditCollections ?? resumen.abonosFiado),
        'ingreso', '', 'customer_payment', 'customer', '', '', '', 'cobrado'
      ]);
      if (hasLocalReconciliation) {
        addRow(['Entradas manuales', formatCashReportAmount(reconciliation.manualEntries), 'ingreso', '', 'manual', '', '', '', '', 'manual']);
        addRow(['Ajustes positivos', formatCashReportAmount(reconciliation.positiveAdjustments), 'ingreso', '', 'cash_adjustment', '', '', '', '', 'ajuste']);
      } else {
        addRow(['Entradas de efectivo (agregado)', reportAmount('entradas_efectivo', 'cash_entries_total', resumen.entradasExtras), 'ingreso agregado', 'El agregado no separa entradas manuales de ajustes.', isCloudCash ? 'cloud_aggregate' : 'local_projection', '', '', '', '', 'agregado']);
        addRow(['Ajustes positivos', 'No disponible', 'ingreso', 'El origen disponible no separa los ajustes positivos.', 'cash_adjustment', '', '', '', '', 'no disponible']);
      }
      addRow(['Salidas', reportAmount('salidas_efectivo', 'cash_exits_total', resumen.totalSalidas), 'egreso', '', '', '', '', '', '', 'salida']);
      addRow(['Ventas reconocidas totales', hasLocalReconciliation ? formatCashReportAmount(reconciliation.recognizedSales) : 'No disponible', 'resumen', hasLocalReconciliation ? '' : 'Agregado de conciliación no disponible.', '', '', '', '', '', hasLocalReconciliation ? 'reconocida' : 'no disponible']);
      addRow(['Costo reconocido (apartados)', hasLocalReconciliation ? formatCashReportAmount(reconciliation.layawayCompletedCost) : 'No disponible', 'resumen', hasLocalReconciliation ? '' : 'Agregado de conciliación no disponible.', 'layaway_conversion', 'layaway', '', '', '', hasLocalReconciliation ? 'reconocido' : 'no disponible']);
      addRow(['Ganancia bruta reconocida (apartados)', hasLocalReconciliation ? formatCashReportAmount(reconciliation.layawayCompletedGrossProfit) : 'No disponible', 'resumen', hasLocalReconciliation ? '' : 'Agregado de conciliación no disponible.', 'layaway_conversion', 'layaway', '', '', '', hasLocalReconciliation ? 'reconocida' : 'no disponible']);
      addRow(['Diferencia sin clasificar', hasLocalReconciliation ? formatCashReportAmount(reconciliation.unclassifiedDifference) : 'No disponible', 'resumen', hasLocalReconciliation ? '' : 'Agregado de conciliación no disponible.', '', '', '', '', '', hasLocalReconciliation ? 'conciliación' : 'no disponible']);
      movimientosCaja.forEach((mov) => addRow([
        `Movimiento: ${mov.concepto || 'Concepto no disponible'}`,
        formatCashReportAmount(mov.monto ?? mov.amount),
        mov.tipo || mov.type || 'Tipo no disponible',
        `Detalle individual; no sumar con los agregados del reporte. ${formatBusinessInstant(mov.fecha || mov.createdAt, businessTimezone) || 'Fecha no disponible'}`,
        mov.source || mov.origen || '',
        mov.referenceType || '',
        mov.referenceId || '',
        mov.layawayId || '',
        mov.paymentId || '',
        mov.source === 'layaway_payment' ? 'anticipo / abono' : (mov.source === 'layaway_refund' ? 'reembolso' : '')
      ], [0, 2, 3, 4, 5, 6, 7, 8, 9]));
      const csvContent = serializeCashReportCsv(headers, rows);
      const blob = new Blob([`\ufeff${csvContent}`], { type: 'text/csv;charset=utf-8;' });
      return { success: true, blob, filename: createCashReportFilename(cajaActual, businessTimezone) };
    } catch (exportError) {
      Logger.error('Error exportando reporte de caja', exportError);
      return { success: false, error: exportError.message };
    }
  }, [businessTimezone, cajaActual, cashMode.networkUnavailable, cashMode.stateKnown, isCloudCash, isHookContextApplied, movimientosCaja, obtenerResumenEstadistico]);

  const descargarReporteCaja = useCallback(async () => {
    const resultado = await exportarReporteCajaCSV();
    if (!isHookContextApplied()) return;
    if (!resultado.success) {
      showMessageModal(`Error al exportar: ${resultado.error}`, null, { type: 'error' });
      return;
    }
    const url = URL.createObjectURL(resultado.blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', resultado.filename);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    showMessageModal('Reporte de caja exportado correctamente.');
  }, [exportarReporteCajaCSV, isHookContextApplied]);

  const verificarExcesoLiquidez = useCallback(async () => {
    if (!cajaActual) return false;
    const rawTotal = await calcularTotalTeorico();
    if (rawTotal === null || rawTotal === undefined || rawTotal === '') return false;
    const totalTeorico = Money.init(rawTotal);
    return totalTeorico.gt(CAJA_CONFIG.MAX_CASH_THRESHOLD);
  }, [cajaActual, calcularTotalTeorico]);

  const runReadInHookContext = useCallback(async (read, staleResult) => {
    if (!isHookContextApplied()) return staleResult;
    try {
      const response = await read();
      return isHookContextApplied() ? response : staleResult;
    } catch (readError) {
      if (!isHookContextApplied()) return staleResult;
      throw readError;
    }
  }, [isHookContextApplied]);

  const readCashHistory = useCallback((options = {}) => runReadInHookContext(
    () => cashRepository.readCashHistory(options),
    { success: false, code: 'ACTOR_CONTEXT_STALE', cashSessions: [], historyCoverage: { complete: false } }
  ), [runReadInHookContext]);

  const readClosedMovements = useCallback((...args) => (
    typeof cashRepository.readClosedMovements === 'function'
      ? runReadInHookContext(
        () => cashRepository.readClosedMovements(...args),
        { success: false, code: 'ACTOR_CONTEXT_STALE', movements: [], sessions: [], historyCoverage: { complete: false } }
      )
      : Promise.resolve({ success: false, code: 'ACTOR_CONTEXT_STALE', movements: [], sessions: [] })
  ), [runReadInHookContext]);

  const listCashSessionsForAudit = useCallback((filters = {}) => runReadInHookContext(
    () => cashRepository.listCashSessionsForAudit(filters),
    { success: false, code: 'ACTOR_CONTEXT_STALE', cashSessions: [], historyCoverage: { complete: false } }
  ), [runReadInHookContext]);

  const getCashSessionDetailForAudit = useCallback((cashSessionId, options = {}) => runReadInHookContext(
    () => cashRepository.getCashSessionDetailForAudit({ cashSessionId, ...options }),
    { success: false, code: 'ACTOR_CONTEXT_STALE', cashSession: null, movements: [] }
  ), [runReadInHookContext]);

  const cerrarCajaAdministrativamente = useCallback(async (input = {}) => {
    if (!isHookContextCurrent()) return { success: false, code: 'ACTOR_CONTEXT_STALE' };
    const response = await cashRepository.adminCloseCashSession(input);
    if (!isHookContextCurrent()) return { ...response, contextStale: true, syncPending: response?.success === true };
    if (response?.success) {
      try {
        const syncResult = await withFinancialTimeout(
          () => sincronizarEstadoCaja(),
          {
            timeoutMs: getFinancialTimeoutMs(input?.timeouts, 'POST_SYNC_MS'),
            code: 'CASH_SYNC_TIMEOUT',
            message: 'El cierre fue confirmado, pero la actualización local está pendiente.',
            phase: 'post_sync'
          }
        );
        if (!syncResult || syncResult.success === false) {
          return {
            ...response,
            syncPending: true,
            syncErrorCode: syncResult?.code || 'CASH_SYNC_PENDING'
          };
        }
        return {
          ...response,
          syncPending: false,
          syncErrorCode: null
        };
      } catch (syncError) {
        Logger.warn('El cierre administrativo fue confirmado, pero la sincronización local quedó pendiente.', syncError);
        return {
          ...response,
          syncPending: true,
          syncErrorCode: syncError?.code || 'CASH_SYNC_TIMEOUT'
        };
      }
    }
    return response;
  }, [isHookContextCurrent, sincronizarEstadoCaja]);

  const adoptarCajaLegacy = useCallback(async (cashSessionId, expectedVersion = null) => {
    if (!isHookContextApplied()) {
      return { success: false, code: 'ACTOR_CONTEXT_STALE', cashSessionId };
    }
    const operation = { context: hookContext };
    if (legacyCashAdoptionInFlightRef.current?.context === hookContext) {
      return {
        success: false,
        code: 'CASH_LEGACY_ADOPTION_RECOVERY_LOCKED',
        message: 'Ya hay una transición de identidad en verificación. Espera a que termine antes de continuar.',
        operationSent: false,
        remoteOutcome: 'not_dispatched',
        cashSessionId
      };
    }
    legacyCashAdoptionInFlightRef.current = operation;
    try {
      const response = await cashRepository.adoptLegacyCashSession({ cashSessionId, expectedVersion });
      if (!isHookContextCurrent()) return { ...response, contextStale: true };
      if (response?.success) await sincronizarEstadoCaja();
      await refreshLegacyCashAdoptionRecoveries();
      return response;
    } finally {
      if (legacyCashAdoptionInFlightRef.current === operation) legacyCashAdoptionInFlightRef.current = null;
    }
  }, [hookContext, isHookContextApplied, isHookContextCurrent, refreshLegacyCashAdoptionRecoveries, sincronizarEstadoCaja]);

  const contextApplied = cashMode.hookContext === hookContext;
  const readStateForContext = readContextState?.context === hookContext ? readContextState : null;
  const contextReadFailed = !contextApplied && readStateForContext?.status === 'failed';
  const displayCashMode = contextApplied ? cashMode : cashRepository.getMode();
  const displayIsCloudCash = Boolean(displayCashMode.cloudEnabled);
  const displayCashActor = contextApplied ? cashActor : displayCashMode.actor;
  const displayIsCloudCashReadOnly = contextApplied
    ? isCloudCashReadOnly
    : Boolean(displayCashMode.authority === FINANCIAL_DATA_AUTHORITY.UNAVAILABLE
      || (displayCashMode.cloudEnabled && (
        !displayCashMode.online
        || displayCashMode.readOnly
        || displayCashMode.stateKnown === false
        || displayCashMode.networkUnavailable
      )));
  const modeSnapshot = useMemo(() => ({
    cashMode: displayCashMode,
    isCloudCash: displayIsCloudCash,
    isCloudCashReadOnly: displayIsCloudCashReadOnly,
    stateKnown: contextApplied && cashMode.stateKnown !== false,
    networkUnavailable: contextApplied && Boolean(cashMode.networkUnavailable),
    financialCode: contextApplied ? cashMode.financialCode || null : null,
    isRetrying: contextApplied && isRetrying,
    cashActor: displayCashActor,
    cashHistoryPreferenceScope: displayIsCloudCash && displayCashMode.licenseKey && displayCashActor?.actorKey
      ? JSON.stringify([
        displayCashMode.licenseKey,
        displayCashActor.deviceRole || (displayCashActor.isStaff ? 'staff' : 'admin'),
        displayCashActor.staffUserId || displayCashActor.adminUserId || null,
        displayCashActor.actorKey
      ])
      : null,
    adminContextCurrent: contextApplied && displayIsCloudCash && cashMode.runtimeKey === runtimeKey
      && matchesCashScope(cashMode, cashRepository.getMode()),
    adminCoverage: contextApplied && cashMode.adminCoverage === true,
    adminCashSessions: contextApplied ? adminCashSessions : [],
    legacyAdminCashSessions: contextApplied ? legacyAdminCashSessions : [],
    legacyCashAdoptionRecoveries: contextApplied ? legacyCashAdoptionRecoveries : []
  }), [contextApplied, displayCashActor, displayCashMode, displayIsCloudCash, displayIsCloudCashReadOnly, runtimeKey, adminCashSessions, cashMode, isRetrying, legacyAdminCashSessions, legacyCashAdoptionRecoveries]);

  return {
    cajaActual: contextApplied ? cajaActual : null,
    historialCajas: contextApplied ? historialCajas : [],
    movimientosCaja: contextApplied ? movimientosCaja : [],
    error: contextApplied ? error : (contextReadFailed ? readStateForContext.error : null),
    isLoading: contextApplied
      ? isLoading
      : !contextReadFailed,
    estadoCaja: contextApplied ? estadoCaja : (contextReadFailed ? 'error' : 'loading'),
    aperturaPendiente: contextApplied ? aperturaPendiente : null,
    totalesTurno: contextApplied ? totalesTurno : zeroTotals,
    ajustarMontoInicial,
    abrirCaja,
    asegurarCajaAbierta,
    realizarAuditoriaYCerrar,
    registrarMovimiento,
    calcularTotalTeorico,
    registrarAjusteCaja,
    sincronizarEstadoCaja,
    reintentarVerificacion,
    obtenerResumenEstadistico,
    exportarReporteCajaCSV,
    descargarReporteCaja,
    verificarExcesoLiquidez,
    readCashHistory,
    readClosedMovements,
    listCashSessionsForAudit,
    getCashSessionDetailForAudit,
    cerrarCajaAdministrativamente,
    adoptarCajaLegacy,
    ...modeSnapshot,
    CAJA_CONFIG
  };
}
