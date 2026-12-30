import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarDays,
  RefreshCw,
  Search,
  ShieldCheck,
  UsersRound
} from 'lucide-react';
import { getCashStatusLabel } from './cashStatusLabel';
import { Money } from '../../../utils/moneyMath';
import { formatCurrencyMXN } from '../../../utils/formatCurrencyMXN';
import { addBusinessCalendarDays, businessDateKeyToStart, getBusinessDateKey } from '../../../utils/businessTime';
import { chooseCashSessionSnapshots, getCashSessionStationLabel } from '../../../services/cash/businessCashSummary';
import { resolveExpectedCashAmount } from '../../../services/cajaProjection';
import { buildCashCloseReceipt } from '../../../services/cash/cashCloseReceipt';
import { compareCashCloseReceiptEvidence } from '../../../services/cash/cashCloseReceiptSnapshotEvidence';
import LazyCashCloseReceiptDialog from '../LazyCashCloseReceiptDialog';
import BusinessInstantValue from '../BusinessInstantValue';
import { getCashClosingModeLabel } from './cashClosingPresentation';

const amountOrNull = (value) => {
  if (value === null || value === undefined || value === '') return null;
  try {
    return Money.init(value);
  } catch {
    return null;
  }
};

const formatMoney = (value) => {
  const amount = amountOrNull(value);
  return amount ? formatCurrencyMXN(Money.toNumber(amount), 'No disponible') : 'No disponible';
};

const formatDate = (value, timeZone) => {
  return (
    <BusinessInstantValue
      value={value}
      timeZone={timeZone}
      missingText="Fecha no disponible"
      invalidText="Fecha inválida"
      futureText="Fecha futura"
    />
  );
};

const getResponsibleName = (session = {}) => (
  session.responsable_apertura ||
  session.responsibleName ||
  session.responsible_name ||
  session.staff_display_name ||
  session.staffDisplayName ||
  session.metadata?.staff_display_name ||
  'Responsable no asignado'
);

const getStaffLabel = (session = {}) => (
  session.staff_display_name ||
  session.staffDisplayName ||
  session.metadata?.staff_display_name ||
  session.metadata?.staffDisplayName ||
  getResponsibleName(session)
);

const getStaffUserId = (session = {}) => session.staffUserId || session.staff_user_id || null;

const getDeviceLabel = (session = {}) => (
  session.device_name ||
  session.deviceName ||
  session.openedByDeviceName ||
  session.opened_by_device_name ||
  session.openingDeviceName ||
  session.opening_device_name ||
  session.metadata?.device_name ||
  session.metadata?.deviceName ||
  session.metadata?.openedByDeviceName ||
  session.metadata?.opened_by_device_name ||
  session.metadata?.openingDeviceName ||
  session.metadata?.opening_device_name ||
  null
);

const formatExpectedCash = (session = {}) => {
  const expected = resolveExpectedCashAmount(session);
  if (expected.status === 'conflicting') return 'Datos contradictorios';
  if (expected.status !== 'available') return 'No disponible';
  return formatCurrencyMXN(Money.toNumber(expected.amount), 'No disponible');
};

const getMovementCount = (session) => {
  const count = session.movements_count ??
    session.movement_count ??
    session.movementsCount ??
    session.metadata?.movements_count;
  const number = typeof count === 'string' && /^\d+$/.test(count.trim()) ? Number(count) : count;
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
};

const matchesStatusFilter = (session = {}, statusFilter) => {
  if (!statusFilter || statusFilter === 'all') return true;
  const sessionStatus = session.estado || session.status || '';
  if (statusFilter === 'open') return ['open', 'abierta'].includes(sessionStatus);
  if (statusFilter === 'closed') return ['closed', 'cerrada'].includes(sessionStatus);
  return sessionStatus === statusFilter;
};

const matchesDateFilter = (session = {}, dateFrom, dateTo, timeZone) => {
  const openedAt = session.fecha_apertura || session.opened_at;
  if (!openedAt) return true;
  const openedDate = getBusinessDateKey(openedAt, timeZone);
  if (!openedDate) return true;
  if (dateFrom && openedDate < dateFrom) return false;
  if (dateTo && openedDate > dateTo) return false;
  return true;
};

const getStatusLabel = (session = {}) => getCashStatusLabel(session.estado || session.status || 'N/A');

const groupCashSessionsById = (sessions = [], unidentifiedPrefix = 'session') => {
  const groups = new Map();
  sessions.forEach((session, index) => {
    const id = session?.id || session?.cash_session_id;
    const key = id ? String(id) : `${unidentifiedPrefix}-unidentified-${index}`;
    const group = groups.get(key) || [];
    group.push(session);
    groups.set(key, group);
  });
  return groups;
};

const resolveCashSessionList = (sessions = [], options = {}) => (
  [...groupCashSessionsById(sessions).values()].map((rows) => chooseCashSessionSnapshots(rows, options))
);

const snapshotOptions = (cashAuthority) => ({
  cashAuthority,
  resolveClosedReceiptEvidence: compareCashCloseReceiptEvidence
});

const hasPartialAuditCoverage = (coverage = null) => Boolean(coverage && (
  coverage.complete === false
  || coverage.syncDeferred === true
  || coverage.truncated === true
  || (Number.isSafeInteger(coverage.omittedCount) && coverage.omittedCount > 0)
));

const getAuditVerificationStatus = (status, source, coverage = null) => {
  if (status === 'failed') return 'failed';
  if (status === 'loading') return 'pending';
  if (status === 'cloud' && source === 'cloud') return hasPartialAuditCoverage(coverage) ? 'partial' : 'verified';
  return 'unverified';
};

const buildStaffOptions = (sessions = []) => {
  const seen = new Set();
  return sessions
    .flatMap((session) => {
      const staffUserId = getStaffUserId(session);
      const label = getStaffLabel(session) || getResponsibleName(session);
      const value = staffUserId || label;
      if (!value || seen.has(value)) return [];
      seen.add(value);
      return [{ value, label, staffUserId }];
    });
};

const matchesStaffFilter = (session, staffFilter) => {
  if (!staffFilter || staffFilter === 'all') return true;
  const staffUserId = getStaffUserId(session);
  if (staffUserId && staffUserId === staffFilter) return true;
  const haystack = [
    getResponsibleName(session),
    getStaffLabel(session),
    session.actorKey
  ].filter(Boolean).join(' ').toLowerCase();
  return haystack.includes(staffFilter.toLowerCase());
};

const CajaStaffAuditPanel = ({
  businessName = null,
  businessTimezone = null,
  isCloudCash = false,
  adminCashSessions = [],
  adminCashSessionsSource = 'cached',
  initialStatus = 'open',
  auditContextKey = 'default',
  listCashSessionsForAudit,
  isReadOnly = false,
  onReviewSession = null
}) => {
  const cashAuthority = isCloudCash ? 'cloud' : 'local';
  const [receipt, setReceipt] = useState(null);
  const [status, setStatus] = useState(initialStatus);
  const [staffFilter, setStaffFilter] = useState('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [message, setMessage] = useState('');
  const [auditPage, setAuditPage] = useState(null);
  const [auditResult, setAuditResult] = useState(null);
  const [auditStatus, setAuditStatus] = useState('idle');
  const requestSequenceRef = useRef(0);
  const currentQueryKeyRef = useRef(null);
  const filterKey = JSON.stringify([status, staffFilter, dateFrom, dateTo]);
  const queryKey = JSON.stringify([auditContextKey, isReadOnly, filterKey]);
  currentQueryKeyRef.current = queryKey;

  const currentAuditResult = auditResult?.scopeKey === auditContextKey
    && auditResult.filterKey === filterKey
    ? auditResult
    : null;
  const sessions = useMemo(() => {
    const options = snapshotOptions(cashAuthority);
    if (!currentAuditResult) return resolveCashSessionList(adminCashSessions, options);
    const adminById = groupCashSessionsById(adminCashSessions, 'admin');
    return [...groupCashSessionsById(currentAuditResult.sessions, 'audit').entries()].map(([id, auditRows]) => {
      const adminRows = adminById.get(id);
      if (!adminRows?.length) return chooseCashSessionSnapshots(auditRows, options);
      if (currentAuditResult.source === 'cloud' && adminCashSessionsSource === 'cached') {
        return chooseCashSessionSnapshots(auditRows, options);
      }
      if (currentAuditResult.source !== 'cloud' && adminCashSessionsSource === 'cloud') {
        return chooseCashSessionSnapshots(adminRows, options);
      }
      return chooseCashSessionSnapshots([...auditRows, ...adminRows], options);
    });
  }, [adminCashSessions, adminCashSessionsSource, cashAuthority, currentAuditResult]);

  const staffOptions = useMemo(
    () => buildStaffOptions([...adminCashSessions, ...sessions]),
    [adminCashSessions, sessions]
  );

  const visibleSessions = useMemo(
    () => sessions.filter((session) => (
      matchesStatusFilter(session, status) &&
      matchesStaffFilter(session, staffFilter) &&
      matchesDateFilter(session, dateFrom, dateTo, businessTimezone)
    )),
    [sessions, status, staffFilter, dateFrom, dateTo, businessTimezone]
  );
  const selectedReceiptSession = receipt?.queryKey === queryKey
    ? visibleSessions.find((session) => String(session.id ?? session.cash_session_id ?? '') === receipt.sessionId)
    : null;
  const selectedCloseReceipt = selectedReceiptSession
    ? buildCashCloseReceipt({ ...receipt.input, session: selectedReceiptSession })
    : null;

  const refreshAudit = async (append = false) => {
    if (!listCashSessionsForAudit) return;
    if (append && (auditPage?.nextOffset === null
      || auditPage?.nextOffset === undefined
      || auditPage.filterKey !== filterKey
      || auditPage.scopeKey !== auditContextKey
      || isReadOnly)) return;
    const requestId = ++requestSequenceRef.current;
    const requestQueryKey = queryKey;
    const isCurrentRequest = () => (
      requestId === requestSequenceRef.current
      && requestQueryKey === currentQueryKeyRef.current
    );
    setReceipt(null);
    setIsRefreshing(true);
    setAuditStatus('loading');
    setMessage('');
    if (!append) setAuditPage(null);

    try {
      const selectedStaff = staffOptions.find((option) => option.value === staffFilter);
      const startDateFrom = dateFrom ? businessDateKeyToStart(dateFrom, businessTimezone) : null;
      const selectedDateToStart = dateTo ? businessDateKeyToStart(dateTo, businessTimezone) : null;
      const selectedDateTo = selectedDateToStart
        ? addBusinessCalendarDays(selectedDateToStart, 1, businessTimezone)?.toISOString() || null
        : new Date().toISOString();
      const upperBound = append ? auditPage.upperBound : selectedDateTo;
      const response = await listCashSessionsForAudit({
        status: status === 'all' ? null : status,
        staffUserId: selectedStaff?.staffUserId || null,
        dateFrom: startDateFrom?.toISOString() || null,
        dateTo: upperBound,
        limit: initialStatus === 'closed' ? 20 : 100,
        ...(initialStatus === 'closed' ? { summaryOnly: true } : {}),
        offset: append ? auditPage.nextOffset : 0,
        force: true,
        allowCache: false
      });

      if (!isCurrentRequest()) return;
      if (response?.success === false) {
        setAuditStatus('failed');
        setMessage(response.message || 'No se pudo cargar la auditoria de staff.');
        return;
      }
      const rows = response?.cashSessions || [];
      const source = response?.source === 'cloud' && !response?.readOnly && !isReadOnly
        ? 'cloud'
        : 'cached';
      const localOnly = source !== 'cloud';
      const responseCoverage = response?.historyCoverage || response?.history_coverage
        || response?.response?.historyCoverage || response?.response?.history_coverage || {};
      const omittedCounts = [response?.omittedCount, response?.omitted_count,
        response?.response?.omittedCount, response?.response?.omitted_count,
        responseCoverage.omittedCount, responseCoverage.omitted_count]
        .map((count) => typeof count === 'number' ? count : /^\d+$/.test(String(count ?? '').trim()) ? Number(count) : 0)
        .filter(Number.isSafeInteger);
      const historyCoverage = {
        syncDeferred: Boolean(response?.syncDeferred || response?.response?.sync_deferred || response?.response?.syncDeferred
          || response?.response?.history_coverage?.sync_deferred || responseCoverage.syncDeferred
          || responseCoverage.sync_deferred),
        truncated: Boolean(response?.truncated || response?.response?.truncated || responseCoverage.truncated),
        omittedCount: Math.max(0, ...omittedCounts),
        ...(typeof responseCoverage.complete === 'boolean' ? { complete: responseCoverage.complete } : {})
      };
      const previousCoverage = append ? currentAuditResult?.historyCoverage : null;
      const combinedCoverage = previousCoverage ? {
        syncDeferred: Boolean(previousCoverage.syncDeferred || historyCoverage.syncDeferred),
        truncated: Boolean(previousCoverage.truncated || historyCoverage.truncated),
        omittedCount: Math.max(previousCoverage.omittedCount || 0, historyCoverage.omittedCount || 0),
        ...(previousCoverage.complete === false || historyCoverage.complete === false ? { complete: false }
          : previousCoverage.complete === true && historyCoverage.complete === true ? { complete: true } : {})
      } : historyCoverage;
      const currentRows = currentAuditResult?.sessions || [];
      const duplicatePageRows = append && rows.some((row) => currentRows.some((previous) => previous.id === row.id));
      if (append && (localOnly || duplicatePageRows)) {
        setAuditPage(null);
        if (duplicatePageRows) {
          setAuditResult({
            scopeKey: auditContextKey,
            filterKey,
            source: currentAuditResult?.source || source,
            historyCoverage: { ...(currentAuditResult?.historyCoverage || {}), ...combinedCoverage, complete: false },
            sessions: currentRows
          });
        }
        setAuditStatus(localOnly ? 'cached' : 'cloud');
        setMessage(localOnly
          ? 'Cloud no disponible. Actualiza para consultar el historial local.'
          : 'La lista cambió durante la consulta. Se conserva la lista anterior como copia parcial no verificada; actualiza para volver a empezar sin duplicados.');
        return;
      }

      setAuditResult({
        scopeKey: auditContextKey,
        filterKey,
        source,
        historyCoverage: combinedCoverage,
        sessions: append ? [...currentRows, ...rows] : rows
      });
      setAuditPage({
        scopeKey: auditContextKey,
        filterKey,
        upperBound,
        nextOffset: localOnly ? null : response?.nextOffset ?? null
      });
      setAuditStatus(localOnly ? 'cached' : 'cloud');
      setMessage(localOnly
        ? initialStatus === 'closed' ? 'Vista local. Puede estar incompleta.' : 'Mostrando el ultimo estado disponible; Cloud no confirmo su frescura.'
        : hasPartialAuditCoverage(historyCoverage) ? 'Consulta parcial. Pendiente de verificación.' : '');
    } catch (error) {
      if (isCurrentRequest()) {
        setAuditStatus('failed');
        setMessage(error?.message || 'No se pudo verificar la auditoria de staff.');
      }
    } finally {
      if (isCurrentRequest()) setIsRefreshing(false);
    }
  };

  useEffect(() => {
    refreshAudit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, auditContextKey, isReadOnly, listCashSessionsForAudit]);

  const displayedSource = currentAuditResult?.source
    || (adminCashSessions.length > 0 ? adminCashSessionsSource : null);
  const currentVerificationStatus = getAuditVerificationStatus(
    auditStatus,
    displayedSource,
    currentAuditResult?.historyCoverage
  );
  const sourceLabel = isRefreshing
    ? 'Consultando Auditoría…'
    : auditStatus === 'failed'
      ? 'No se pudo verificar la consulta actual; se conserva el último estado disponible.'
      : displayedSource === 'cloud'
        ? currentVerificationStatus === 'partial'
          ? 'Fuente: consulta Cloud parcial; cobertura histórica incompleta.'
          : currentVerificationStatus === 'verified' ? 'Fuente: consulta Cloud confirmada.'
            : initialStatus === 'closed' ? 'Fuente: consulta Cloud disponible. Sincronización pendiente de verificación.'
              : 'Fuente: consulta Cloud disponible.'
        : displayedSource === 'cached'
          ? `Fuente: ${currentAuditResult?.source === 'cached' || adminCashSessionsSource === 'cached'
            ? 'último estado disponible, sin verificación Cloud'
            : 'estado Cloud recibido'}.`
          : 'Fuente: no hay una consulta administrativa disponible.';

  return (
    <section id="caja-staff-audit" className="caja-card staff-audit-card" aria-labelledby="staff-audit-title">
      <div className="section-header">
        <div className="section-heading">
          <span className="section-heading-icon" aria-hidden="true">
            <UsersRound size={19} />
          </span>
          <div>
            <p className="section-eyebrow">Auditoria admin</p>
            <h3 id="staff-audit-title" className="section-title">Cajas auditables</h3>
          </div>
        </div>
        <span className="items-count">{visibleSessions.length}</span>
      </div>

      <div className="cash-opening-notice">
        <ShieldCheck size={18} aria-hidden="true" />
        <p>La auditoría incluye cajas de staff y puede mostrar tu propia caja de administrador.</p>
      </div>

      {(message || isReadOnly) && (
        <div className="cash-opening-notice cash-opening-notice--warning">
          <ShieldCheck size={18} aria-hidden="true" />
          <p>{message || 'Caja cloud en modo solo consulta. Puedes revisar el ultimo estado cacheado.'}</p>
        </div>
      )}

      <div className="staff-audit-filters">
        <label className="filter-control">
          <Search size={17} aria-hidden="true" />
          <select value={status} onChange={(event) => setStatus(event.target.value)} className="filter-select" aria-label="Filtrar auditoria por estado">
            <option value="open">Abiertas</option>
            <option value="closed">Cerradas</option>
            <option value="all">Todas</option>
          </select>
        </label>

        <label className="filter-control">
          <UsersRound size={17} aria-hidden="true" />
          <select value={staffFilter} onChange={(event) => setStaffFilter(event.target.value)} className="filter-select" aria-label="Filtrar auditoria por staff">
            <option value="all">Todos los staff</option>
            {staffOptions.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>

        <label className="filter-control">
          <CalendarDays size={17} aria-hidden="true" />
          <input type="date" value={dateFrom} onChange={(event) => setDateFrom(event.target.value)} className="search-input" aria-label="Fecha desde" />
        </label>

        <label className="filter-control">
          <CalendarDays size={17} aria-hidden="true" />
          <input type="date" value={dateTo} onChange={(event) => setDateTo(event.target.value)} className="search-input" aria-label="Fecha hasta" />
        </label>

        <button type="button" className="btn-clear-filters staff-audit-refresh" onClick={() => refreshAudit()} disabled={isRefreshing}>
          <RefreshCw size={16} aria-hidden="true" />
          {isRefreshing ? 'Actualizando' : 'Actualizar'}
        </button>
      </div>

      <p className="staff-audit-meta" role="status" aria-live="polite">{sourceLabel}</p>

      <div className="staff-audit-list">
        {visibleSessions.length === 0 ? (
          <div className="empty-state">
            <UsersRound className="empty-state-icon" size={30} aria-hidden="true" />
            <p>No hay cajas para los filtros actuales.</p>
          </div>
        ) : (
          visibleSessions.map((session) => {
            const staffLabel = getStaffLabel(session);
            const deviceLabel = getDeviceLabel(session);
            const statusLabel = getStatusLabel(session);
            const statusTone = statusLabel === 'abierta' ? 'success' : 'neutral';
            const countedAmount = session.monto_cierre ?? session.closing_counted_amount;
            const hasCountValue = countedAmount !== null && countedAmount !== undefined && countedAmount !== '';
            const countedSafe = amountOrNull(countedAmount);
            const hasSessionCount = Boolean(countedSafe && countedSafe.gte(0));
            const sessionStatus = String(session.status ?? session.estado ?? '').toLowerCase();
            const isOpenSession = sessionStatus === 'open' || sessionStatus === 'abierta';
            const isClosedSession = sessionStatus === 'closed' || sessionStatus === 'cerrada';
            const closingMode = String(session.closingMode ?? session.closing_mode ?? '').toLowerCase();
            const closingModeLabel = isClosedSession
              ? getCashClosingModeLabel(closingMode)
              : 'Cierre no registrado';
            const isExplicitUnverifiedClose = isClosedSession && closingMode === 'admin_unverified' && !hasCountValue;
            const awaitingCount = isOpenSession && !hasCountValue;
            const verificationStatus = getAuditVerificationStatus(
              auditStatus,
              displayedSource,
              currentAuditResult?.historyCoverage
            );
            const closeReceipt = isClosedSession ? buildCashCloseReceipt({
              session,
              source: displayedSource === 'cloud' ? 'history_cloud' : 'history_local',
              cashAuthority,
              historyCoverage: currentAuditResult?.historyCoverage,
              syncDeferred: currentAuditResult?.historyCoverage?.syncDeferred,
              omittedCount: currentAuditResult?.historyCoverage?.omittedCount,
              businessName,
              businessTimezone,
              verificationStatus
            }) : null;
            const closeDifference = closeReceipt?.amounts?.difference;
            const conflicting = closeReceipt?.hasContradictoryEvidence === true;
            const needsCloseReview = closeReceipt?.hasUnresolvedFinancialEvidence === true;
            const closeConflictFields = Array.isArray(session.cashCloseReceiptConflictFields)
              ? session.cashCloseReceiptConflictFields : [];
            const closeIncompleteFields = Array.isArray(session.cashCloseReceiptIncompleteFields)
              ? session.cashCloseReceiptIncompleteFields : [];
            const closeIdentityUnresolved = session.cashIdentityConflict === true || closeConflictFields.includes('identity');
            const closeFieldLabel = (field, value) => closeIdentityUnresolved || closeConflictFields.includes(field)
              ? 'Datos contradictorios'
              : closeIncompleteFields.includes(field) || closeIncompleteFields.includes('status')
                ? 'Dato no disponible' : value;
            const difference = isClosedSession
              ? closeDifference?.status === 'available' ? closeDifference.amount : null
              : hasSessionCount ? amountOrNull(session.diferencia ?? session.cash_difference) : null;
            const differenceLabel = isClosedSession
              ? isExplicitUnverifiedClose ? 'Cierre sin conteo · Diferencia no determinada'
                : conflicting ? 'Datos contradictorios' : closeDifference?.label || 'Dato no disponible'
              : difference
                ? `${difference.eq(0) ? 'Caja cuadrada' : difference.gt(0) ? 'Sobrante' : 'Faltante'} · ${formatMoney(difference.abs())}`
                : awaitingCount
                  ? 'Pendiente de conteo'
                  : isExplicitUnverifiedClose
                    ? 'Cierre sin conteo · Diferencia no determinada'
                    : 'Dato no disponible';
            const countDisplay = isClosedSession
              ? closeFieldLabel('counted', hasSessionCount ? formatMoney(countedSafe)
                : isExplicitUnverifiedClose ? 'No contado' : 'Dato no disponible')
              : hasSessionCount
                ? formatMoney(countedSafe)
              : !hasCountValue && isOpenSession
                ? 'Pendiente de conteo'
                : isExplicitUnverifiedClose
                  ? 'No contado'
                  : 'Dato no disponible';
            const expectedDisplay = isClosedSession
              ? closeFieldLabel('expected', formatExpectedCash(session)) : formatExpectedCash(session);
            const openingFundDisplay = isClosedSession
              ? closeFieldLabel('openingFund', formatMoney(session.monto_inicial ?? session.opening_amount))
              : formatMoney(session.monto_inicial ?? session.opening_amount);
            const auditedClosingModeLabel = isClosedSession
              ? closeFieldLabel('closingMode', closingModeLabel) : closingModeLabel;
            const movementCount = getMovementCount(session);
            const cashSales = session.ventas_efectivo ?? session.cash_sales_total;

            return (
              <article key={session.id} className="staff-audit-item">
                <div className="staff-audit-item-header">
                  <div className="staff-audit-item-identity">
                    <strong>{getCashSessionStationLabel(session)}</strong>
                    <span className="staff-audit-meta">Responsable: {getResponsibleName(session)}</span>
                  </div>
                  <span className={`status-badge ${statusTone}`}>
                    {statusLabel}
                  </span>
                </div>

                <div className="staff-audit-primary">
                  <span className="staff-audit-primary-field">
                    <small>Apertura</small>
                    <strong>{formatDate(session.fecha_apertura || session.opened_at, businessTimezone)}</strong>
                  </span>
                  {isClosedSession && <span className="staff-audit-primary-field">
                    <small>Cierre del turno</small>
                    <strong>{formatDate(session.fecha_cierre || session.closed_at, businessTimezone)}</strong>
                  </span>}
                  <span className="staff-audit-primary-field staff-audit-primary-field--expected">
                    <small>{isClosedSession ? 'Esperado al cierre' : 'Efectivo esperado'}</small>
                    <strong>{expectedDisplay}</strong>
                  </span>
                  <span className="staff-audit-primary-field staff-audit-primary-field--difference">
                    <small>Diferencia de cierre</small>
                    <strong className={!difference || difference.eq(0) ? '' : difference.gt(0) ? 'amount positive' : 'amount negative'}>
                      {differenceLabel}
                    </strong>
                  </span>
                  <span className="staff-audit-primary-field">
                    <small>Movimientos</small>
                    <strong>{movementCount ?? 'No disponible'}</strong>
                    {movementCount !== null && <small>Según el resumen de la sesión. Los tipos incluidos pueden variar.</small>}
                  </span>
                </div>

                <div className="staff-audit-actions">
                  {isClosedSession ? (
                    <button type="button" className="business-cash-review"
                      onClick={event => setReceipt({
                        queryKey,
                        sessionId: String(session.id ?? session.cash_session_id ?? ''),
                        trigger: event.currentTarget,
                        input: { businessName, businessTimezone,
                          cashAuthority,
                          source: displayedSource === 'cloud' ? 'history_cloud' : 'history_local',
                          historyCoverage: currentAuditResult?.historyCoverage,
                          syncDeferred: currentAuditResult?.historyCoverage?.syncDeferred,
                          omittedCount: currentAuditResult?.historyCoverage?.omittedCount,
                          verificationStatus: getAuditVerificationStatus(
                            auditStatus,
                            displayedSource,
                            currentAuditResult?.historyCoverage
                          ) }
                      })}>{conflicting ? 'Revisar datos contradictorios'
                        : needsCloseReview ? 'Revisar evidencia incompleta' : 'Ver comprobante'}</button>
                  ) : onReviewSession && (
                    <button type="button" className="business-cash-review" onClick={() => onReviewSession(session)} disabled={isReadOnly}>
                      {isReadOnly ? 'Sin conexion' : 'Revisar'}
                    </button>
                  )}
                  <details className="caja-disclosure staff-audit-details">
                    <summary>Detalles</summary>
                    <div className="staff-audit-secondary">
                      <span><small>Modalidad del cierre</small><strong>{auditedClosingModeLabel}</strong></span>
                      <span><small>Cierre</small><strong>{formatDate(session.fecha_cierre || session.closed_at, businessTimezone)}</strong></span>
                      <span><small>Conteo físico</small><strong>{countDisplay}</strong></span>
                      <span><small>Monto inicial</small><strong>{openingFundDisplay}</strong></span>
                      <span><small>Ventas en efectivo netas</small><strong>{formatMoney(cashSales)}</strong></span>
                      <span><small>Entradas</small><strong>{formatMoney(session.entradas_efectivo)}</strong></span>
                      <span><small>Salidas</small><strong>{formatMoney(session.salidas_efectivo)}</strong></span>
                      <span><small>Abonos/clientes</small><strong>{formatMoney(session.abonos_fiado ?? session.customer_payments_total)}</strong></span>
                      {staffLabel && <span><small>Staff</small><strong>{staffLabel}</strong></span>}
                      {deviceLabel && <span><small>Dispositivo</small><strong>{deviceLabel}</strong></span>}
                    </div>
                  </details>
                </div>
              </article>
            );
          })
        )}
      </div>

      {auditPage?.nextOffset !== null && auditPage?.nextOffset !== undefined && auditPage.filterKey === filterKey && !isReadOnly && (
        <button type="button" className="ui-button ui-button--secondary ui-button--sm" onClick={() => refreshAudit(true)} disabled={isRefreshing}>
          {isRefreshing ? 'Cargando…' : 'Cargar más cajas'}
        </button>
      )}
      {status !== 'closed' && <p className="staff-audit-meta">Selecciona Revisar para cargar movimientos y eventos de auditoria de una sola caja.</p>}
      {selectedReceiptSession && selectedCloseReceipt && (
        <LazyCashCloseReceiptDialog receiptInput={{
          ...receipt.input,
          session: selectedReceiptSession
        }} receipt={selectedCloseReceipt}
          returnFocusRef={{ current: receipt.trigger }} onClose={() => setReceipt(null)} />
      )}
    </section>
  );
};

export default CajaStaffAuditPanel;
