import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Archive,
  CalendarClock,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  UserRound
} from 'lucide-react';
import { Money } from '../../../utils/moneyMath';
import { formatCurrencyMXN } from '../../../utils/formatCurrencyMXN';
import { getCashSessionStationLabel } from '../../../services/cash/businessCashSummary';
import { formatBusinessInstant } from '../../../utils/businessTime';
import { getCashStatusLabel } from './cashStatusLabel';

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

const CajaHistoryList = ({
  historial: localHistory,
  itemsPerPage = 10,
  title = 'Historial de cortes',
  eyebrow = 'Turnos anteriores',
  isCloudCash = false,
  isReadOnly = false,
  readCashHistory = null,
  historyPreferenceScope = null,
  businessTimezone = null
}) => {
  const [paginaActual, setPaginaActual] = useState(1);
  const [cloudHistory, setCloudHistory] = useState(null);
  const [loadingCloud, setLoadingCloud] = useState(false);
  const [preferCloud, setPreferCloud] = useState(false);
  const [cloudIncomplete, setCloudIncomplete] = useState(false);
  const [historyMessage, setHistoryMessage] = useState('');
  const preferenceScopeHash = useMemo(() => hashScope(historyPreferenceScope), [historyPreferenceScope]);
  const requestSequenceRef = useRef(0);
  const loadingCloudRef = useRef(false);
  const currentScopeHashRef = useRef(preferenceScopeHash);
  currentScopeHashRef.current = preferenceScopeHash;
  const historial = useMemo(() => cloudHistory ?? localHistory ?? [], [cloudHistory, localHistory]);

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
    if (!readCashHistory || loadingCloudRef.current || isReadOnly) return;
    const requestSequence = ++requestSequenceRef.current;
    const requestScopeHash = preferenceScopeHash;
    loadingCloudRef.current = true;
    setLoadingCloud(true);
    setPaginaActual(1);
    setHistoryMessage('Consultando historial Cloud…');
    if (persistPreference) {
      setPreferCloud(true);
      writeCloudPreference(requestScopeHash);
    }
    try {
      const response = await readCashHistory();
      if (requestSequence !== requestSequenceRef.current || requestScopeHash !== currentScopeHashRef.current) return;
      if (response?.success !== true || !Array.isArray(response.cashSessions)) {
        throw new Error(response?.message || 'No se pudo consultar el historial Cloud.');
      }
      setCloudHistory(response.cashSessions);
      const incomplete = Boolean(response.syncDeferred || response.omittedCount);
      setCloudIncomplete(incomplete);
      setHistoryMessage([
        incomplete ? 'Historial Cloud parcial; no se confirmó su integridad.' : 'Historial Cloud consultado.',
        response.syncDeferred ? 'Existen cambios todavía pendientes de sincronización.' : '',
        response.omittedCount ? `${response.omittedCount} sesiones sin identidad financiera verificable no se muestran.` : ''
      ].filter(Boolean).join(' '));
    } catch (error) {
      if (requestSequence !== requestSequenceRef.current || requestScopeHash !== currentScopeHashRef.current) return;
      setHistoryMessage(error?.message || 'No se pudo consultar el historial Cloud.');
    } finally {
      if (requestSequence === requestSequenceRef.current) {
        loadingCloudRef.current = false;
        setLoadingCloud(false);
      }
    }
  }, [isReadOnly, preferenceScopeHash, readCashHistory]);

  useEffect(() => {
    requestSequenceRef.current += 1;
    loadingCloudRef.current = false;
    setLoadingCloud(false);
    setCloudHistory(null);
    setCloudIncomplete(false);
    setPaginaActual(1);
    const shouldPreferCloud = Boolean(isCloudCash && readCloudPreference(preferenceScopeHash));
    setPreferCloud(shouldPreferCloud);
    setHistoryMessage('');
    if (shouldPreferCloud && readCashHistory && !isReadOnly) {
      void loadCloudHistory({ persistPreference: false });
    }
  }, [isCloudCash, isReadOnly, loadCloudHistory, preferenceScopeHash, readCashHistory]);

  const showLocalHistory = () => {
    requestSequenceRef.current += 1;
    loadingCloudRef.current = false;
    setLoadingCloud(false);
    setCloudHistory(null);
    setCloudIncomplete(false);
    setPreferCloud(false);
    setPaginaActual(1);
    clearCloudPreference(preferenceScopeHash);
    setHistoryMessage('Vista local de los cortes disponibles.');
  };

  const historyControls = isCloudCash && (
    <div className="cash-opening-notice">
      <div>
        <p>{cloudHistory === null
          ? preferCloud
            ? 'Preferencia Cloud activa. Se muestra la vista local mientras se consulta o si Cloud no está disponible.'
            : 'Vista local de los cortes disponibles (puede estar incompleta).'
          : cloudIncomplete ? 'Consulta Cloud parcial al momento de la lectura.' : 'Consulta Cloud al momento de la lectura.'}</p>
        {historyMessage && <p role="status">{historyMessage}</p>}
        {readCashHistory && (
          <div className="cash-history-controls">
            <button type="button" className="ui-button ui-button--secondary ui-button--sm" onClick={() => loadCloudHistory()} disabled={loadingCloud || isReadOnly}>
              {loadingCloud ? 'Consultando…' : isReadOnly ? 'Cloud no disponible' : cloudHistory === null ? 'Consultar historial Cloud' : 'Actualizar historial Cloud'}
            </button>
            {cloudHistory !== null && (
              <button type="button" className="ui-button ui-button--ghost ui-button--sm" onClick={showLocalHistory}>
                Ver vista local
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );

  const historialRender = useMemo(() => {
    const startIndex = (paginaActual - 1) * itemsPerPage;
    const historialPaginado = historialOrdenado.slice(startIndex, startIndex + itemsPerPage);

    return historialPaginado.map((c) => {
      const rawDifference = c.diferencia ?? c.cash_difference;
      const countedAmount = c.monto_cierre ?? c.closing_counted_amount;
      const countedSafe = amountOrNull(countedAmount);
      const hasCountValue = countedAmount !== null && countedAmount !== undefined && countedAmount !== '';
      const hasPhysicalCount = hasCountValue && countedSafe !== null;
      const diffSafe = amountOrNull(rawDifference);
      const openingDifference = c.diferencia_apertura ?? c.opening_difference;
      const openingCounted = c.monto_conteo_inicial ?? c.opening_counted_amount;
      const openingSuggested = c.monto_fondo_sugerido ?? c.opening_suggested_amount;
      const nextShiftFund = c.monto_fondo_siguiente_turno ?? c.next_shift_fund;
      const staffUserId = c.staffUserId || c.staff_user_id || null;
      const responsible = c.responsable_apertura
        || c.responsibleName
        || c.responsible_name
        || c.staff_display_name
        || c.staffDisplayName
        || 'Responsable no asignado';
      const openedAt = c.fecha_apertura || c.opened_at || null;
      const closedAt = c.fecha_cierre || c.closed_at || null;
      const opened = openedAt ? new Date(openedAt) : null;
      const closed = closedAt ? new Date(closedAt) : null;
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
      const hasDeterminedDifference = hasPhysicalCount && diffSafe !== null;
      const differenceDisplay = !hasCountValue
        ? isClosedSession
          ? 'Diferencia no determinada'
          : isOpenSession
            ? 'Pendiente de conteo'
            : 'Dato no disponible'
        : !hasPhysicalCount
          ? 'Dato no disponible'
        : !hasDeterminedDifference
          ? 'Dato no disponible'
          : diffSafe.eq(0)
            ? `Caja cuadrada · ${formatCurrencyMXN(0)}`
            : `${diffSafe.gt(0) ? 'Sobrante' : 'Faltante'} · ${formatCurrencyMXN(Money.toNumber(diffSafe.abs()))}`;

      return {
        id: c.id,
        cierrePrincipal: closed && !Number.isNaN(closed.getTime())
          ? formatBusinessInstant(closed, businessTimezone, {
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit'
          })
          : 'Fecha de cierre no disponible',
        aperturaDetalle: opened && !Number.isNaN(opened.getTime())
          ? formatBusinessInstant(opened, businessTimezone, {
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit'
          })
          : 'Fecha de apertura no disponible',
        cierreDetalle: closed && !Number.isNaN(closed.getTime())
          ? formatBusinessInstant(closed, businessTimezone, {
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit'
          })
          : 'Fecha de cierre no disponible',
        estado: c.estado || c.status || 'cerrada',
        station: getCashSessionStationLabel(c),
        responsible,
        actor: isCloudSession ? (isStaffSession ? 'Caja de staff' : 'Caja admin') : 'Caja local',
        isCuadrada: hasDeterminedDifference && diffSafe.eq(0),
        hasPhysicalCount,
        hasDeterminedDifference,
        cierre: hasPhysicalCount
          ? formatCurrencyMXN(Money.toNumber(countedSafe), 'Dato no disponible')
          : !hasCountValue && isOpenSession ? 'Pendiente de conteo' : 'Dato no disponible',
        dif: differenceDisplay,
        statusLabel: !hasCountValue
          ? isClosedSession
            ? 'Cierre sin conteo'
            : isOpenSession
              ? 'Pendiente de conteo'
              : 'Dato no disponible'
          : !hasPhysicalCount
            ? 'Dato no disponible'
          : !hasDeterminedDifference
            ? 'Dato no disponible'
            : diffSafe.eq(0) ? 'Caja cuadrada' : diffSafe.gt(0) ? 'Sobrante' : 'Faltante',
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
  }, [historialOrdenado, paginaActual, itemsPerPage, isCloudCash, businessTimezone]);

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
                <strong className="movement-title">Cierre: {c.cierrePrincipal}</strong>
                <span className={`ui-badge ${c.isCuadrada ? 'ui-badge--success' : !c.hasDeterminedDifference ? 'ui-badge--neutral' : 'ui-badge--danger'} status-badge ${c.isCuadrada ? 'success' : !c.hasDeterminedDifference ? 'neutral' : 'error'}`}>
                  {c.statusLabel}
                </span>
              </div>
              <div className="movement-details">
                <span>Estación: {c.station}</span>
                <span>Estado: {getCashStatusLabel(c.estado)}</span>
                <span>Efectivo contado: {c.cierre}</span>
                <span className={`history-difference ${c.difTone}`}>Diferencia: {c.dif}</span>
                <span><UserRound size={12} aria-hidden="true" /> {c.responsible}</span>
                <span>{c.actor}</span>
              </div>
              <details className="history-technical-details">
                  <summary>Detalles</summary>
                  <div className="history-technical-meta">
                    <span>Abierta: {c.aperturaDetalle}</span>
                    <span>Cerrada: {c.cierreDetalle}</span>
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
    </section>
  );
};

export default CajaHistoryList;
