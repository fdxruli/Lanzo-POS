import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Archive,
  CalendarClock,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FileText,
  UserRound
} from 'lucide-react';
import CajaMovementsList from './CajaMovementsList';
import { getBusinessInstantPresentation } from '../../../utils/businessTime';
import { Money } from '../../../utils/moneyMath';
import { formatCurrencyMXN } from '../../../utils/formatCurrencyMXN';
import { getCashSessionStationLabel } from '../../../services/cash/businessCashSummary';
import BusinessInstantValue from '../BusinessInstantValue';
import { getCashClosingModeLabel } from './cashClosingPresentation';
import { getCashStatusLabel } from './cashStatusLabel';
import LazyCashCloseReceiptDialog from '../LazyCashCloseReceiptDialog';
import { buildCashCloseReceipt } from '../../../services/cash/cashCloseReceipt';

const HISTORY_PREFERENCE_KEY = 'lanzo:caja-history-source:v1';

const hashScope = (scope) => {
  if (!scope) return null;
  let first = 2166136261;
  let second = 2246822519;
  const value = String(scope);
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 16777619);
    second = Math.imul(second ^ code, 3266489917);
  }
  return `${(first >>> 0).toString(36)}${(second >>> 0).toString(36)}`;
};

const readCloudPreference = (scopeHash) => {
  if (!scopeHash) return false;
  try {
    const preference = JSON.parse(globalThis.sessionStorage?.getItem(HISTORY_PREFERENCE_KEY) || 'null');
    return preference?.version === 1
      && preference?.scopeHash === scopeHash
      && preference?.source === 'cloud';
  } catch {
    return false;
  }
};

const writeCloudPreference = (scopeHash) => {
  if (!scopeHash) return;
  try {
    globalThis.sessionStorage?.setItem(HISTORY_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      scopeHash,
      source: 'cloud'
    }));
  } catch {
    // A blocked session storage leaves the preference local to this render.
  }
};

const clearCloudPreference = (scopeHash) => {
  if (!scopeHash) return;
  try {
    const preference = JSON.parse(globalThis.sessionStorage?.getItem(HISTORY_PREFERENCE_KEY) || 'null');
    if (preference?.scopeHash === scopeHash) globalThis.sessionStorage?.removeItem(HISTORY_PREFERENCE_KEY);
  } catch {
    // A blocked session storage does not prevent switching to the local view.
  }
};

const amountOrNull = (value) => {
  if (value === null || value === undefined || value === '') return null;
  try {
    return Money.init(value);
  } catch {
    return null;
  }
};

const mergeHistoryCoverage = (...coverageValues) => {
  const sources = coverageValues.flat().filter(source => source && typeof source === 'object');
  if (sources.length === 0) return null;
  const truncated = sources.some(source => source.truncated === true);
  const syncDeferred = sources.some(source => source.syncDeferred === true);
  const omittedCount = Math.max(0, ...sources.map(source => (
    Number.isSafeInteger(source.omittedCount) && source.omittedCount > 0 ? source.omittedCount : 0
  )));
  return {
    ...Object.assign({}, ...sources),
    complete: sources.some(source => source.complete === true)
      && sources.every(source => source.complete !== false)
      && !truncated && !syncDeferred && omittedCount === 0,
    truncated,
    syncDeferred,
    omittedCount,
    message: [...sources].reverse().find(source => typeof source.message === 'string' && source.message)?.message
  };
};

// A keyed instance owns each read, including retries and A → B → A.
function LocalRead({ read, id, children, active = true, providedValue }) {
  const [state, setState] = useState({ status: 'idle', value: null });
  const [attempt, retry] = useState(0);
  const requestSequenceRef = useRef(0);

  useLayoutEffect(() => {
    if (!active) return undefined;
    const requestSequence = ++requestSequenceRef.current;
    let current = true;
    setState(previous => ({ ...previous, status: 'loading' }));
    Promise.resolve().then(() => read(id)).then(value => {
      if (current && requestSequence === requestSequenceRef.current) {
        setState({ status: 'ready', value });
      }
    }).catch(() => {
      if (current && requestSequence === requestSequenceRef.current) {
        setState(previous => ({ ...previous, status: 'error' }));
      }
    });
    return () => {
      current = false;
      if (requestSequence === requestSequenceRef.current) requestSequenceRef.current += 1;
    };
  }, [active, id, read, attempt]);

  const renderValue = value => {
    const hasMovementWrapper = !Array.isArray(value) && Array.isArray(value?.movements);
    const hasSessionWrapper = !Array.isArray(value) && Array.isArray(value?.sessions);
    const historyCoverage = hasMovementWrapper || hasSessionWrapper ? value.historyCoverage || { complete: false } : null;
    const rows = hasMovementWrapper ? value.movements : hasSessionWrapper ? value.sessions : value;
    return children(rows, historyCoverage);
  };
  const hasProvidedValue = providedValue !== undefined;
  const displayValue = hasProvidedValue ? providedValue : state.value;
  const isBusy = !hasProvidedValue && active && (state.status === 'idle' || state.status === 'loading');
  const isError = !hasProvidedValue && state.status === 'error';
  const hasValue = displayValue !== null;
  const statusMessage = hasValue
    ? 'Actualizando el historial. La lectura anterior permanece oculta hasta verificarse.'
    : isError ? '' : isBusy ? 'Consultando historial…' : 'Historial no consultado.';
  const errorMessage = hasValue
    ? 'No se pudo revalidar el historial. Los datos conservados pertenecen a una lectura anterior y pueden estar desactualizados.'
    : 'Historial no disponible.';
  return <>
    <p role="status" hidden={!isBusy || hasValue}>{statusMessage}</p>
    {isBusy && hasValue && <p role="status">{statusMessage}</p>}
    {isError && <p role="alert">{errorMessage} <button type="button" onClick={() => retry(value => value + 1)}>Reintentar</button></p>}
    {hasValue
      ? <div hidden={isBusy} style={isBusy ? undefined : { display: 'contents' }}>{renderValue(displayValue)}</div>
      : !isBusy && !isError && <p role="status">{statusMessage}</p>}
  </>;
}

function ClosedTurns({ sessions, read, cloud, isActive = true, historyCoverage = null, ...props }) {
  const [selected, select] = useState('');
  const turns = [...sessions].sort((a, b) => Date.parse(b.fecha_cierre || b.closed_at) - Date.parse(a.fecha_cierre || a.closed_at));
  const turn = turns.find(s => s.id === selected) || turns[0];
  if (!turn) {
    const message = historyCoverage?.complete === false
      ? historyCoverage.message || 'La consulta parcial no incluye turnos cerrados verificables.'
      : 'No hay turnos cerrados disponibles en esta vista.';
    return <p role="status">{message}</p>;
  }
  const list = (rows, localCoverage = null) => {
    const coverage = mergeHistoryCoverage(historyCoverage, localCoverage, turn.historyCoverage) || { complete: false };
    return <CajaMovementsList key={turn.id} historical movimientos={rows || []} historyCoverage={coverage} {...props} />;
  };
  const providedMovements = cloud ? {
    movements: turn.historyMovements || [],
    historyCoverage: turn.historyCoverage || historyCoverage
  } : undefined;
  return <>
    <label style={{ display: 'grid', gap: 4, marginBlock: 12 }}>Turno cerrado
      <select className="filter-select" style={{ minWidth: 0, width: '100%', minHeight: 44 }} value={turn.id} onChange={e => select(e.target.value)}>
        {turns.map(s => <option key={s.id} value={s.id}>
          {[getBusinessInstantPresentation(s.fecha_cierre || s.closed_at, props.businessTimezone).formatted,
            s.responsable_apertura || s.responsibleName || s.responsible_name || s.staff_display_name,
            getCashSessionStationLabel(s)].filter(Boolean).join(' · ')}
        </option>)}
      </select>
    </label>
    <LocalRead
      key={turn.id}
      read={read}
      id={turn.id}
      active={isActive && !cloud}
      providedValue={providedMovements}
    >
      {list}
    </LocalRead>
  </>;
}

const CajaHistoryList = ({
  movementMode = false,
  readClosedMovements,
  historial: localHistory,
  itemsPerPage = 10,
  title = 'Historial de cortes',
  eyebrow = 'Turnos anteriores',
  isCloudCash = false,
  isReadOnly = false,
  isActive = true,
  readCashHistory = null,
  historyPreferenceScope = null,
  businessName = null,
  businessTimezone = null
}) => {
  const [paginaActual, setPaginaActual] = useState(1);
  const [cloudHistory, setCloudHistory] = useState(null);
  const [cloudHistoryScopeHash, setCloudHistoryScopeHash] = useState(null);
  const [loadingCloud, setLoadingCloud] = useState(false);
  const [preferCloud, setPreferCloud] = useState(false);
  const [cloudIncomplete, setCloudIncomplete] = useState(false);
  const [cloudCoverage, setCloudCoverage] = useState(null);
  const [cloudUnavailable, setCloudUnavailable] = useState(false);
  const [cloudNeedsVerification, setCloudNeedsVerification] = useState(false);
  const [historyMessage, setHistoryMessage] = useState('');
  const [selectedReceipt, setSelectedReceipt] = useState(null);
  const preferenceScopeHash = useMemo(() => hashScope(JSON.stringify([
    historyPreferenceScope,
    isReadOnly ? 'read_only' : 'authorized'
  ])), [historyPreferenceScope, isReadOnly]);
  const requestSequenceRef = useRef(0);
  const loadingCloudRef = useRef(false);
  const activeRequestScopeHashRef = useRef(null);
  const wasActiveRef = useRef(isActive);
  const isActiveRef = useRef(isActive);
  const cloudSnapshotRef = useRef({ history: cloudHistory, scopeHash: cloudHistoryScopeHash });
  isActiveRef.current = isActive;
  cloudSnapshotRef.current = { history: cloudHistory, scopeHash: cloudHistoryScopeHash };
  const currentScopeHashRef = useRef(preferenceScopeHash);
  currentScopeHashRef.current = preferenceScopeHash;
  const scopedCloudHistory = isCloudCash && !isReadOnly && cloudHistoryScopeHash === preferenceScopeHash
    ? cloudHistory
    : null;
  const isLoadingCurrentCloudHistory = loadingCloud
    && activeRequestScopeHashRef.current === preferenceScopeHash
    && isCloudCash
    && !isReadOnly;
  const cloudCoverageNeedsVerification = movementMode && scopedCloudHistory !== null
    && (cloudNeedsVerification || cloudUnavailable || isLoadingCurrentCloudHistory);
  const effectiveCloudCoverage = useMemo(() => {
    if (!cloudCoverageNeedsVerification) return cloudCoverage;
    const verificationMessage = cloudUnavailable
      ? 'No se pudo confirmar la cobertura Cloud actual; los datos conservados pertenecen a una lectura anterior.'
      : 'La cobertura de la lectura Cloud conservada aún requiere verificación.';
    return {
      ...(cloudCoverage || {}),
      complete: false,
      message: [cloudCoverage?.message, verificationMessage].filter(Boolean).join(' ')
    };
  }, [cloudCoverage, cloudCoverageNeedsVerification, cloudUnavailable]);
  const historial = useMemo(() => scopedCloudHistory ?? localHistory ?? [], [localHistory, scopedCloudHistory]);
  const currentReceiptSource = scopedCloudHistory !== null ? 'history_cloud' : 'history_local';
  const selectedReceiptSession = selectedReceipt?.scopeHash === preferenceScopeHash
    && selectedReceipt?.source === currentReceiptSource
    ? historial.find((session) => String(session?.id || session?.cash_session_id || '') === selectedReceipt.id)
    : null;
  const selectedReceiptCoverage = useMemo(() => selectedReceiptSession
    ? mergeHistoryCoverage(
      currentReceiptSource === 'history_cloud' ? effectiveCloudCoverage : null,
      selectedReceiptSession.historyCoverage
    )
    : null, [currentReceiptSource, effectiveCloudCoverage, selectedReceiptSession]);
  const selectedReceiptInput = useMemo(() => selectedReceiptSession
    ? ({
      session: selectedReceiptSession,
      source: currentReceiptSource,
      cashAuthority: isCloudCash ? 'cloud' : 'local',
      historyCoverage: selectedReceiptCoverage,
      syncDeferred: selectedReceiptCoverage?.syncDeferred,
      omittedCount: selectedReceiptCoverage?.omittedCount,
      businessName,
      businessTimezone
    })
    : null, [businessName, businessTimezone, currentReceiptSource, isCloudCash, selectedReceiptCoverage, selectedReceiptSession]);
  const selectedCloseReceipt = useMemo(() => selectedReceiptInput
    ? buildCashCloseReceipt(selectedReceiptInput)
    : null, [selectedReceiptInput]);
  useLayoutEffect(() => {
    setSelectedReceipt(null);
  }, [currentReceiptSource, isCloudCash, isReadOnly, preferenceScopeHash]);

  const historialOrdenado = useMemo(() => [...historial].sort((left, right) => {
    const leftClosedAt = Date.parse(left.fecha_cierre || left.closed_at || '');
    const rightClosedAt = Date.parse(right.fecha_cierre || right.closed_at || '');
    const leftHasCloseDate = Number.isFinite(leftClosedAt);
    const rightHasCloseDate = Number.isFinite(rightClosedAt);
    if (leftHasCloseDate !== rightHasCloseDate) return leftHasCloseDate ? -1 : 1;
    if (leftHasCloseDate && leftClosedAt !== rightClosedAt) return rightClosedAt - leftClosedAt;
    return String(left.id || '').localeCompare(String(right.id || ''));
  }), [historial]);

  const loadCloudHistory = useCallback(async ({ persistPreference = true } = {}) => {
    if (!readCashHistory || loadingCloudRef.current || isReadOnly || !isCloudCash) return;
    const requestSequence = ++requestSequenceRef.current;
    const requestScopeHash = preferenceScopeHash;
    const hasCurrentSnapshot = cloudSnapshotRef.current.scopeHash === requestScopeHash
      && cloudSnapshotRef.current.history !== null;
    const keepSnapshotDuringRefresh = movementMode && hasCurrentSnapshot;
    loadingCloudRef.current = true;
    activeRequestScopeHashRef.current = requestScopeHash;
    setLoadingCloud(true);
    if (!keepSnapshotDuringRefresh) {
      setCloudHistory(null);
      setCloudHistoryScopeHash(null);
      setCloudCoverage(null);
      setCloudIncomplete(false);
      setPaginaActual(1);
    }
    setCloudNeedsVerification(keepSnapshotDuringRefresh);
    setCloudUnavailable(false);
    setHistoryMessage('');
    if (persistPreference) {
      setPreferCloud(true);
      writeCloudPreference(requestScopeHash);
    }
    try {
      const response = movementMode ? await readCashHistory({ includeMovements: true }) : await readCashHistory();
      if (requestSequence !== requestSequenceRef.current || requestScopeHash !== currentScopeHashRef.current) return;
      if (response?.success !== true || !Array.isArray(response.cashSessions)) {
        throw new Error(response?.message || 'No se pudo consultar el historial Cloud.');
      }
      setCloudHistory(response.cashSessions);
      setCloudHistoryScopeHash(requestScopeHash);
      const previousCoverage = response.historyCoverage || {};
      const truncated = Boolean(response.truncated || previousCoverage.truncated);
      const syncDeferred = Boolean(response.syncDeferred || response.response?.sync_deferred || previousCoverage.syncDeferred);
      const omittedCount = Number(response.omittedCount ?? previousCoverage.omittedCount) || 0;
      const coverage = {
        ...previousCoverage,
        truncated,
        syncDeferred,
        omittedCount,
        complete: previousCoverage.complete !== false && !truncated && !syncDeferred && omittedCount === 0
      };
      setCloudCoverage(coverage);
      const incomplete = coverage.complete === false;
      setCloudIncomplete(incomplete);
      setCloudNeedsVerification(!isActiveRef.current);
      setCloudUnavailable(false);
      setHistoryMessage([
        truncated ? 'Se alcanzó el límite de la consulta. Pueden faltar turnos o movimientos.' : '',
        syncDeferred ? 'Existen cambios todavía pendientes de sincronización.' : '',
        omittedCount ? `${omittedCount} ${movementMode ? 'registros' : 'sesiones'} sin identidad financiera verificable no se muestran.` : ''
      ].filter(Boolean).join(' '));
    } catch (error) {
      if (requestSequence !== requestSequenceRef.current || requestScopeHash !== currentScopeHashRef.current) return;
      const hasCurrentSnapshotAfterFailure = cloudSnapshotRef.current.scopeHash === requestScopeHash
        && cloudSnapshotRef.current.history !== null
        && movementMode;
      if (!hasCurrentSnapshotAfterFailure) {
        setCloudHistory(null);
        setCloudHistoryScopeHash(null);
        setCloudCoverage(null);
        setCloudIncomplete(false);
      }
      setCloudNeedsVerification(true);
      setCloudUnavailable(true);
      const detail = String(error?.message || '').trim();
      setHistoryMessage(hasCurrentSnapshotAfterFailure
        ? 'La lectura Cloud anterior quedó sin revalidar; su contenido puede estar desactualizado.'
        : detail && !/^(cloud no disponible|no se pudo consultar el historial cloud)/i.test(detail)
          ? `Detalle de consulta: ${detail}`
          : '');
    } finally {
      if (requestSequence === requestSequenceRef.current) {
        loadingCloudRef.current = false;
        activeRequestScopeHashRef.current = null;
        setLoadingCloud(false);
      }
    }
  }, [isCloudCash, isReadOnly, movementMode, preferenceScopeHash, readCashHistory]);

  useEffect(() => {
    requestSequenceRef.current += 1;
    loadingCloudRef.current = false;
    activeRequestScopeHashRef.current = null;
    setLoadingCloud(false);
    setCloudHistory(null);
    setCloudHistoryScopeHash(null);
    setCloudCoverage(null);
    setCloudIncomplete(false);
    setCloudUnavailable(false);
    setPaginaActual(1);
    const shouldPreferCloud = Boolean(isCloudCash && readCloudPreference(preferenceScopeHash));
    setPreferCloud(shouldPreferCloud);
    setCloudNeedsVerification(shouldPreferCloud);
    setHistoryMessage('');
    if (shouldPreferCloud && readCashHistory && !isReadOnly && isActiveRef.current) {
      void loadCloudHistory({ persistPreference: false });
    }
  }, [isCloudCash, isReadOnly, loadCloudHistory, preferenceScopeHash, readCashHistory]);

  useEffect(() => () => {
    requestSequenceRef.current += 1;
    loadingCloudRef.current = false;
    activeRequestScopeHashRef.current = null;
  }, []);

  useLayoutEffect(() => {
    const wasActive = wasActiveRef.current;
    wasActiveRef.current = isActive;
    if (!movementMode || !isCloudCash || isReadOnly || !readCashHistory || !preferCloud) return;
    if (!isActive) {
      setCloudNeedsVerification(true);
      if (loadingCloudRef.current) {
        requestSequenceRef.current += 1;
        loadingCloudRef.current = false;
        activeRequestScopeHashRef.current = null;
        setLoadingCloud(false);
      }
      return;
    }
    if (!wasActive && !loadingCloudRef.current) {
      void loadCloudHistory({ persistPreference: false });
    }
  }, [isActive, isCloudCash, isReadOnly, loadCloudHistory, movementMode, preferCloud, readCashHistory]);

  const showLocalHistory = () => {
    requestSequenceRef.current += 1;
    loadingCloudRef.current = false;
    activeRequestScopeHashRef.current = null;
    setLoadingCloud(false);
    setCloudHistory(null);
    setCloudHistoryScopeHash(null);
    setCloudCoverage(null);
    setCloudIncomplete(false);
    setCloudUnavailable(false);
    setCloudNeedsVerification(false);
    setPreferCloud(false);
    setPaginaActual(1);
    clearCloudPreference(preferenceScopeHash);
    setHistoryMessage('');
  };

  const historyStatusLabel = isLoadingCurrentCloudHistory
    ? 'Consulta Cloud en curso; la lectura anterior permanece oculta hasta verificarse.'
    : scopedCloudHistory !== null
      ? cloudNeedsVerification || cloudUnavailable
        ? 'Consulta Cloud no revalidada; se conserva una lectura anterior que puede estar desactualizada.'
        : cloudIncomplete
          ? 'Consulta Cloud parcial; su cobertura no está completa al momento de la lectura.'
          : 'Consulta Cloud completa y vigente al momento de la lectura.'
    : isReadOnly
      ? 'Cloud no disponible para esta sesión. Se muestra la vista local, que puede estar incompleta.'
      : cloudUnavailable
          ? 'Cloud no disponible. Se muestra la vista local, que puede estar incompleta.'
          : preferCloud
            ? 'Preferencia Cloud activa; la vista local se muestra mientras Cloud no confirma los datos.'
            : 'Vista local de los cortes disponibles (puede estar incompleta).';
  const historyNoticeClass = scopedCloudHistory !== null && !cloudIncomplete && !cloudNeedsVerification && !cloudUnavailable && !isLoadingCurrentCloudHistory
    ? 'cash-opening-notice'
    : 'cash-opening-notice cash-opening-notice--warning';

  const historyControls = isCloudCash && (
    <div className={historyNoticeClass}>
      <div>
        <div className="cash-history-status" role="status" aria-live="polite" aria-atomic="true">
          <p>{movementMode
            ? isLoadingCurrentCloudHistory
              ? 'Consultando movimientos Cloud…'
              : scopedCloudHistory !== null
                ? historyStatusLabel
                : (cloudUnavailable || isReadOnly ? 'Cloud no disponible. ' : '') + 'Consulta parcial · Vista local de esta estación. Puede estar incompleta.'
            : historyStatusLabel}</p>
          {historyMessage && <p className="cash-history-status__detail">{historyMessage}</p>}
        </div>
        <div className="cash-history-controls">
          {readCashHistory && (
            <button type="button" className="ui-button ui-button--secondary ui-button--sm" onClick={() => loadCloudHistory()} disabled={isLoadingCurrentCloudHistory || isReadOnly}>
              {isLoadingCurrentCloudHistory
                ? 'Consultando…'
                : isReadOnly
                  ? 'Cloud no disponible'
                  : scopedCloudHistory !== null
                    ? 'Actualizar historial Cloud'
                    : cloudUnavailable ? 'Reintentar historial Cloud' : 'Consultar historial Cloud'}
            </button>
          )}
          {(scopedCloudHistory !== null || preferCloud) && (
            <button type="button" className="ui-button ui-button--ghost ui-button--sm" onClick={showLocalHistory}>
              Ver vista local
            </button>
          )}
        </div>
      </div>
    </div>
  );

  const historialRender = useMemo(() => {
    if (movementMode) return [];
    const startIndex = (paginaActual - 1) * itemsPerPage;
    const historialPaginado = historialOrdenado.slice(startIndex, startIndex + itemsPerPage);

    return historialPaginado.map((c) => {
      const rawDifference = c.diferencia ?? c.cash_difference;
      const countedAmount = c.monto_cierre ?? c.closing_counted_amount;
      const hasCountValue = countedAmount !== null && countedAmount !== undefined && countedAmount !== '';
      const openingDifference = c.diferencia_apertura ?? c.opening_difference;
      const openingCounted = c.monto_conteo_inicial ?? c.opening_counted_amount;
      const openingSuggested = c.monto_fondo_sugerido ?? c.opening_suggested_amount;
      const nextShiftFund = c.monto_fondo_siguiente_turno ?? c.next_shift_fund;
      const closingModeValue = c.closingMode ?? c.closing_mode;
      const staffUserId = c.staffUserId || c.staff_user_id || null;
      const responsible = c.responsable_apertura
        || c.responsibleName
        || c.responsible_name
        || c.staff_display_name
        || c.staffDisplayName
        || 'Responsable no asignado';
      const openedAt = c.fecha_apertura || c.opened_at || null;
      const closedAt = c.fecha_cierre || c.closed_at || null;
      const isCloudSession = Boolean(c.cloudCash || isCloudCash);
      const isStaffSession = Boolean(
        c.deviceRole === 'staff'
        || c.device_role === 'staff'
        || staffUserId
        || String(c.actorKey || c.actor_key || '').startsWith('staff:')
      );
      const sessionStatus = String(c.estado || c.status || '').toLowerCase();
      const isClosedSession = sessionStatus === 'cerrada' || sessionStatus === 'closed';
      const isOpenSession = sessionStatus === 'abierta' || sessionStatus === 'open';
      const closingMode = String(c.closingMode ?? c.closing_mode ?? '').toLowerCase();
      const isExplicitUnverifiedClose = isClosedSession && closingMode === 'admin_unverified';
      const receiptCoverage = mergeHistoryCoverage(
        currentReceiptSource === 'history_cloud' ? cloudCoverage : null,
        c.historyCoverage
      );
      const closeReceipt = isClosedSession ? buildCashCloseReceipt({
        session: c,
        source: currentReceiptSource,
        cashAuthority: isCloudCash ? 'cloud' : 'local',
        historyCoverage: receiptCoverage,
        syncDeferred: receiptCoverage?.syncDeferred,
        omittedCount: receiptCoverage?.omittedCount,
        businessName,
        businessTimezone
      }) : null;
      const closeDifference = closeReceipt?.amounts?.difference;
      const closeCounted = closeReceipt?.amounts?.counted;
      const closeExpected = closeReceipt?.amounts?.expected;
      const countedSafe = isClosedSession
        ? closeCounted?.status === 'available' ? closeCounted.amount : null
        : amountOrNull(countedAmount);
      const hasPhysicalCount = isClosedSession
        ? closeCounted?.status === 'available' && closeCounted.amount.gte(0)
        : hasCountValue && countedSafe !== null && countedSafe.gte(0);
      const diffSafe = isClosedSession
        ? closeDifference?.status === 'available' ? closeDifference.amount : null
        : amountOrNull(rawDifference);
      const hasDeterminedDifference = isClosedSession
        ? closeDifference?.status === 'available' && (
          !closeDifference.amount.eq(0)
          || (hasPhysicalCount && closeExpected?.status === 'available')
        )
        : hasPhysicalCount && diffSafe !== null;
      const isCuadrada = isClosedSession
        ? hasDeterminedDifference && hasPhysicalCount && closeExpected?.status === 'available' && diffSafe.eq(0)
        : hasDeterminedDifference && diffSafe.eq(0);
      const differenceDisplay = isClosedSession
        ? closeDifference?.label || (isExplicitUnverifiedClose ? 'Diferencia no determinada' : 'Dato no disponible')
        : !hasCountValue
          ? isOpenSession ? 'Pendiente de conteo' : 'Dato no disponible'
          : !hasPhysicalCount || !hasDeterminedDifference
            ? 'Dato no disponible'
            : diffSafe.eq(0)
              ? `Caja cuadrada · ${formatCurrencyMXN(0)}`
              : `${diffSafe.gt(0) ? 'Sobrante' : 'Faltante'} · ${formatCurrencyMXN(Money.toNumber(diffSafe.abs()))}`;
      const statusLabel = isClosedSession
        ? closeDifference?.status === 'available'
          ? closeDifference.amount.eq(0)
            ? isCuadrada ? 'Caja cuadrada' : 'Diferencia registrada'
            : closeDifference.amount.gt(0) ? 'Sobrante' : 'Faltante'
          : closeDifference?.status === 'conflicting'
            ? 'Dato contradictorio'
          : isExplicitUnverifiedClose
            ? 'Cierre sin conteo'
            : 'Dato no disponible'
        : !hasCountValue
          ? isOpenSession ? 'Pendiente de conteo' : 'Dato no disponible'
          : !hasPhysicalCount || !hasDeterminedDifference
            ? 'Dato no disponible'
            : diffSafe.eq(0) ? 'Caja cuadrada' : diffSafe.gt(0) ? 'Sobrante' : 'Faltante';

      return {
        id: c.id,
        canViewReceipt: Boolean(isClosedSession && c.id),
        openedAt,
        closedAt,
        closingModeLabel: getCashClosingModeLabel(closingModeValue),
        estado: c.estado || c.status || 'cerrada',
        station: getCashSessionStationLabel(c),
        responsible,
        actor: isCloudSession ? (isStaffSession ? 'Caja de staff' : 'Caja admin') : 'Caja local',
        isCuadrada,
        hasPhysicalCount,
        hasDeterminedDifference,
        cierre: hasPhysicalCount
          ? formatCurrencyMXN(Money.toNumber(countedSafe), 'Dato no disponible')
          : !hasCountValue && isOpenSession
            ? 'Pendiente de conteo'
            : !hasCountValue && isExplicitUnverifiedClose
              ? 'No contado'
              : 'Dato no disponible',
        dif: differenceDisplay,
        statusLabel,
        difTone: !hasDeterminedDifference || diffSafe.eq(0)
          ? 'neutral'
          : diffSafe.gt(0)
            ? 'positive'
            : 'negative',
        fondoInicial: c.monto_inicial ?? c.opening_amount,
        aperturaContada: openingCounted,
        aperturaSugerida: openingSuggested,
        diferenciaApertura: openingDifference,
        fondoSiguiente: nextShiftFund,
        comentarios: c.comentarios_auditoria || c.audit_comments || ''
      };
    });
  }, [businessName, businessTimezone, cloudCoverage, currentReceiptSource, historialOrdenado,
    paginaActual, itemsPerPage, isCloudCash, movementMode]);

  const totalPaginas = Math.ceil(historialOrdenado.length / itemsPerPage);

  const handlePaginaAnterior = () => setPaginaActual((p) => Math.max(1, p - 1));
  const handlePaginaSiguiente = () => setPaginaActual((p) => Math.min(totalPaginas, p + 1));

  const sectionHeading = (
    <div className="section-header">
      <div className="section-heading">
        <span className="section-heading-icon" aria-hidden="true">
          <CalendarClock size={19} />
        </span>
        <div>
          <p className="section-eyebrow">{eyebrow}</p>
          <h3 id="history-title" className="section-title">{title}</h3>
        </div>
      </div>
      {historial.length > 0 && <span className="ui-badge ui-badge--neutral items-count">{historial.length}</span>}
    </div>
  );

  if (movementMode) {
    const isShowingCloud = scopedCloudHistory !== null;
    const localCoverage = isCloudCash ? null : { complete: false };
    const turns = (sessions, coverage = localCoverage) => <ClosedTurns
      sessions={sessions}
      cloud={isShowingCloud}
      isActive={isActive}
      read={readClosedMovements}
      historyCoverage={isShowingCloud ? effectiveCloudCoverage : coverage}
      businessTimezone={businessTimezone}
      isCloudCash={isCloudCash}
    />;
    const cloudSessions = isShowingCloud
      ? { sessions: scopedCloudHistory, historyCoverage: effectiveCloudCoverage }
      : undefined;
    const localIsActive = isActive && !isShowingCloud && (!preferCloud || cloudUnavailable);
    return <>
      {historyControls}
      <div hidden={isLoadingCurrentCloudHistory}>
        {!isCloudCash && <p role="status">Consulta parcial · Vista local de esta estación. Puede estar incompleta.</p>}
        <LocalRead
          read={readClosedMovements}
          active={localIsActive}
          providedValue={cloudSessions}
        >
          {turns}
        </LocalRead>
      </div>
    </>;
  }

  if (historial.length === 0) {
    return (
      <section id="caja-history-container" className="ui-card ui-card--compact caja-card" aria-labelledby="history-title">
        {sectionHeading}
        {historyControls}
        <div className="ui-empty-state empty-state">
          <Archive className="empty-state-icon" size={30} aria-hidden="true" />
          <p>{isCloudCash && cloudHistory === null ? 'No hay cortes en la vista local.' : cloudIncomplete ? 'No se pudo confirmar si existen más cortes.' : 'No hay historial de cortes registrados.'}</p>
        </div>
      </section>
    );
  }

  return (
    <section id="caja-history-container" className="ui-card ui-card--compact caja-card" aria-labelledby="history-title">
      {sectionHeading}
        {historyControls}

      <div className="history-list">
        {historialRender.map((c) => (
          <div key={c.id} className="history-item">
            <span className={`history-status-icon ${c.isCuadrada ? 'success' : !c.hasDeterminedDifference ? 'neutral' : 'error'}`} aria-hidden="true">
              {c.isCuadrada ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}
            </span>
            <div className="history-content">
              <div className="movement-header">
                <strong className="movement-title">Cierre: <BusinessInstantValue value={c.closedAt} timeZone={businessTimezone} missingText="Fecha de cierre no disponible" invalidText="Fecha de cierre inválida" futureText="Fecha de cierre futura" /></strong>
                <span className={`ui-badge ${c.isCuadrada ? 'ui-badge--success' : !c.hasDeterminedDifference ? 'ui-badge--neutral' : 'ui-badge--danger'} status-badge ${c.isCuadrada ? 'success' : !c.hasDeterminedDifference ? 'neutral' : 'error'}`}>
                  {c.statusLabel}
                </span>
              </div>
              <div className="movement-details">
                <span>Estación: {c.station}</span>
                <span>Estado: {getCashStatusLabel(c.estado)}</span>
                <span>Efectivo contado: {c.cierre}</span>
                <span className={`history-difference ${c.difTone}`}>Diferencia: {c.dif}</span>
                <span className="history-responsible"><UserRound size={12} aria-hidden="true" /> <small>Responsable de apertura</small><strong>{c.responsible}</strong></span>
                <span>{c.actor}</span>
              </div>
              {c.canViewReceipt && (
                <div className="history-receipt-action">
                  <button
                    type="button"
                    className="ui-button ui-button--secondary ui-button--sm"
                    aria-label={`Ver comprobante del corte de ${c.station}`}
                    onClick={(event) => {
                      setSelectedReceipt({
                        id: String(c.id),
                        scopeHash: preferenceScopeHash,
                        source: currentReceiptSource,
                        trigger: event.currentTarget
                      });
                    }}
                  >
                    <FileText size={15} aria-hidden="true" /> Ver comprobante
                  </button>
                </div>
              )}
              <details className="history-technical-details">
                  <summary>Detalles</summary>
                  <div className="history-technical-meta">
                    <span><small>Modalidad del cierre</small><strong>{c.closingModeLabel}</strong></span>
                    <span><small>Fecha y hora de apertura</small><strong><BusinessInstantValue value={c.openedAt} timeZone={businessTimezone} missingText="Fecha de apertura no disponible" invalidText="Fecha de apertura inválida" futureText="Fecha de apertura futura" /></strong></span>
                    <span><small>Fecha y hora de cierre</small><strong><BusinessInstantValue value={c.closedAt} timeZone={businessTimezone} missingText="Fecha de cierre no disponible" invalidText="Fecha de cierre inválida" futureText="Fecha de cierre futura" /></strong></span>
                    <span>Fondo inicial: {c.fondoInicial !== null && c.fondoInicial !== undefined ? formatCurrencyMXN(Money.toNumber(c.fondoInicial), 'Dato no disponible') : 'Dato no disponible'}</span>
                    <span>Contado al abrir: {c.aperturaContada !== null && c.aperturaContada !== undefined ? formatCurrencyMXN(Money.toNumber(c.aperturaContada), 'Dato no disponible') : 'Dato no disponible'}</span>
                    <span>Fondo de referencia al abrir: {c.aperturaSugerida !== null && c.aperturaSugerida !== undefined ? formatCurrencyMXN(Money.toNumber(c.aperturaSugerida), 'Dato no disponible') : 'Dato no disponible'}</span>
                    <span>Diferencia de apertura respecto al fondo de referencia: {c.diferenciaApertura !== null && c.diferenciaApertura !== undefined ? formatCurrencyMXN(Money.toNumber(c.diferenciaApertura), 'Dato no disponible') : 'Dato no disponible'}</span>
                    <span>Fondo declarado para el siguiente turno: {c.fondoSiguiente !== null && c.fondoSiguiente !== undefined ? formatCurrencyMXN(Money.toNumber(c.fondoSiguiente), 'Dato no disponible') : 'No declarado'}</span>
                    {c.comentarios && <span>Comentarios: {c.comentarios}</span>}
                  </div>
              </details>
            </div>
          </div>
        ))}
      </div>

      {totalPaginas > 1 && (
        <div className="pagination">
          <button type="button" className="ui-button ui-button--ghost ui-button--sm" onClick={handlePaginaAnterior} disabled={paginaActual === 1} aria-label="Página anterior">
            <ChevronLeft size={16} aria-hidden="true" />
            Anterior
          </button>
          <span>Página {paginaActual} de {totalPaginas}</span>
          <button type="button" className="ui-button ui-button--ghost ui-button--sm" onClick={handlePaginaSiguiente} disabled={paginaActual === totalPaginas} aria-label="Página siguiente">
            Siguiente
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        </div>
      )}
      {selectedReceiptInput && (
        <LazyCashCloseReceiptDialog
          receiptInput={selectedReceiptInput}
          receipt={selectedCloseReceipt}
          returnFocusRef={{ current: selectedReceipt?.trigger || null }}
          onClose={() => setSelectedReceipt(null)}
        />
      )}
    </section>
  );
};

export default CajaHistoryList;
