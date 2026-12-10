import { useState, useMemo } from 'react';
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
import { getCashSessionStationLabel } from '../../../services/cash/businessCashSummary';
import { formatBusinessInstant } from '../../../utils/businessTime';
import { getCashStatusLabel } from './cashStatusLabel';

const CajaHistoryList = ({
  historial: localHistory,
  itemsPerPage = 10,
  title = 'Historial de cortes',
  eyebrow = 'Turnos anteriores',
  isCloudCash = false,
  isReadOnly = false,
  readCashHistory = null,
  businessTimezone = null
}) => {
  const [paginaActual, setPaginaActual] = useState(1);
  const [cloudHistory, setCloudHistory] = useState(null);
  const [loadingCloud, setLoadingCloud] = useState(false);
  const [cloudIncomplete, setCloudIncomplete] = useState(false);
  const [historyMessage, setHistoryMessage] = useState('');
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

  const loadCloudHistory = async () => {
    if (!readCashHistory || loadingCloud || isReadOnly) return;
    setLoadingCloud(true);
    setCloudHistory(null);
    setCloudIncomplete(false);
    setPaginaActual(1);
    setHistoryMessage('');
    try {
      const response = await readCashHistory();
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
      setHistoryMessage(error?.message || 'No se pudo consultar el historial Cloud.');
    } finally {
      setLoadingCloud(false);
    }
  };

  const historyControls = isCloudCash && (
    <div className="cash-opening-notice">
      <div>
        <p>{cloudHistory === null ? 'Vista local de los cortes disponibles (puede estar incompleta).' : cloudIncomplete ? 'Consulta Cloud parcial al momento de la lectura.' : 'Consulta Cloud al momento de la lectura.'}</p>
        {historyMessage && <p role="status">{historyMessage}</p>}
        {readCashHistory && (
          <button type="button" className="ui-button ui-button--secondary ui-button--sm" onClick={loadCloudHistory} disabled={loadingCloud || isReadOnly}>
            {loadingCloud ? 'Consultando…' : isReadOnly ? 'Cloud no disponible' : 'Consultar historial Cloud'}
          </button>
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
      const hasPhysicalCount = countedAmount !== null && countedAmount !== undefined;
      const hasDeterminedDifference = hasPhysicalCount && rawDifference !== null && rawDifference !== undefined;
      const diffSafe = Money.init(rawDifference ?? 0);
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
          ? `$${Money.toNumber(countedAmount).toFixed(2)}`
          : 'No disponible',
        dif: hasDeterminedDifference
          ? `${diffSafe.gt(0) ? '+' : diffSafe.lt(0) ? '-' : ''}$${Money.toNumber(diffSafe.abs()).toFixed(2)}`
          : 'No determinada',
        statusLabel: !hasPhysicalCount
          ? 'Sin conteo'
          : !hasDeterminedDifference
            ? 'Diferencia no determinada'
            : diffSafe.eq(0) ? 'Cuadrada' : 'Descuadre',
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
                    <span>Fondo inicial: {c.fondoInicial !== null && c.fondoInicial !== undefined ? `$${Money.toNumber(c.fondoInicial).toFixed(2)}` : 'No disponible'}</span>
                    <span>Contado al abrir: {c.aperturaContada !== null && c.aperturaContada !== undefined ? `$${Money.toNumber(c.aperturaContada).toFixed(2)}` : 'No disponible'}</span>
                    <span>Fondo de referencia al abrir: {c.aperturaSugerida !== null && c.aperturaSugerida !== undefined ? `$${Money.toNumber(c.aperturaSugerida).toFixed(2)}` : 'No disponible'}</span>
                    <span>Diferencia de apertura respecto al fondo de referencia: {c.diferenciaApertura !== null && c.diferenciaApertura !== undefined ? `$${Money.toNumber(c.diferenciaApertura).toFixed(2)}` : 'No calculada'}</span>
                    <span>Fondo declarado para el siguiente turno: {c.fondoSiguiente !== null && c.fondoSiguiente !== undefined ? `$${Money.toNumber(c.fondoSiguiente).toFixed(2)}` : 'No declarado'}</span>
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
