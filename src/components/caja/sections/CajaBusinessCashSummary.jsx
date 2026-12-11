import { AlertTriangle, Building2, Clock3, UserRound, UsersRound } from 'lucide-react';
import { Money } from '../../../utils/moneyMath';
import { formatCurrencyMXN } from '../../../utils/formatCurrencyMXN';
import {
  buildBusinessCashSummary,
  getCashSessionAge,
  getCashSessionStationLabel,
  isStaffCashSession
} from '../../../services/cash/businessCashSummary';
import { getCashSessionAttentionDomId } from '../../../services/cash/cashSessionAgeAttention';
import { areCashStationsEquivalent, isCanonicalCashStation, isLocalStationKey } from '../../../services/cash/cashStation';
import { formatBusinessInstant } from '../../../utils/businessTime';

const formatMoney = (value) => formatCurrencyMXN(Money.toNumber(value || 0), 'Dato no disponible');

const getResponsibleName = (session = {}) => (
  session.responsible_name ||
  session.responsibleName ||
  session.responsable_apertura ||
  session.staff_display_name ||
  session.staffDisplayName ||
  'Responsable no asignado'
);

const getOpenedAt = (session = {}) => session.opened_at || session.fecha_apertura;

const formatOpenedAt = (value, timeZone) => {
  if (value === null || value === undefined || value === '') return 'Fecha de apertura no disponible';
  const openedAt = Date.parse(value);
  if (!Number.isFinite(openedAt)) return 'Fecha de apertura inválida';
  if (openedAt > Date.now()) return 'Fecha de apertura inconsistente';
  const formatted = formatBusinessInstant(value, timeZone);
  return !formatted
    ? 'Fecha de apertura inválida'
    : formatted;
};

const getExpectedCash = (session = {}) => (
  session.expected_cash_total ?? session.total_teorico_cloud ?? 0
);

const getStationIdentity = (session = {}) => [
  session.cashStationId,
  session.cash_station_id,
  session.localStationKey,
  session.local_station_key,
  session.metadata?.cashStationId,
  session.metadata?.cash_station_id
].find((value) => isCanonicalCashStation(value) || isLocalStationKey(value)) || null;

const CajaBusinessCashSummary = ({
  adminOpenSessions = [],
  cajaActual = null,
  onReviewSession = null,
  isReadOnly = false,
  attentionSessionId = null,
  currentStationId = null,
  currentStationIdentityVerified = false,
  businessTimezone = null
}) => {
  const summary = buildBusinessCashSummary(adminOpenSessions, cajaActual);
  const activeStationId = currentStationId || getStationIdentity(cajaActual || {});
  const activeStationVerified = Boolean(
    currentStationIdentityVerified
    || isCanonicalCashStation(activeStationId)
    || isLocalStationKey(activeStationId)
  );
  const currentStationSession = summary.sessions.find((session) => (
    (cajaActual?.id || cajaActual?.cash_session_id)
      && String(session.id || session.cash_session_id) === String(cajaActual.id || cajaActual.cash_session_id)
  ) || (
    activeStationId
    && getStationIdentity(session)
    && areCashStationsEquivalent(getStationIdentity(session), activeStationId)
  )) || null;
  const currentSessionId = cajaActual?.id || cajaActual?.cash_session_id || null;
  const visibleSessions = currentStationSession
    ? summary.sessions.filter((session) => String(session.id || session.cash_session_id) !== String(currentStationSession.id || currentStationSession.cash_session_id))
    : summary.sessions;
  const isMyCurrentSession = Boolean(currentSessionId && currentStationSession
    && String(currentSessionId) === String(currentStationSession.id || currentStationSession.cash_session_id));

  return (
    <section className="caja-card business-cash-card" aria-labelledby="business-cash-title">
      <div className="section-header">
        <div className="section-heading">
          <span className="section-heading-icon" aria-hidden="true"><Building2 size={19} /></span>
          <div>
            <p className="section-eyebrow">Estaciones físicas</p>
            <h2 id="business-cash-title" className="section-title">Cajas abiertas por estación</h2>
          </div>
        </div>
        <span className="items-count">
          {summary.openCount} {summary.openCount === 1 ? 'turno abierto' : 'turnos abiertos'}
        </span>
      </div>

      {summary.otherAdminCount > 0 && (
        <div className="cash-opening-notice cash-opening-notice--warning" role="status">
          <AlertTriangle size={18} aria-hidden="true" />
          <p>
            Tienes {summary.otherAdminCount} otra{summary.otherAdminCount === 1 ? '' : 's'} caja administrativa
            {summary.otherAdminCount === 1 ? '' : 's'} abierta{summary.otherAdminCount === 1 ? '' : 's'}. Cada caja mantiene su efectivo por separado.
          </p>
        </div>
      )}

      <div className="business-cash-current-station" role="status">
        <strong>{isMyCurrentSession ? 'Mi turno' : 'Esta estación'}</strong>
        {currentStationSession ? (
          <p>
            {isMyCurrentSession ? 'Tu turno está abierto desde ' : 'Hay un turno abierto desde '}{formatOpenedAt(getOpenedAt(currentStationSession), businessTimezone)}.
            {' '}Efectivo esperado: {formatMoney(getExpectedCash(currentStationSession))}.
            {' '}Estación: {getCashSessionStationLabel(currentStationSession)}.
          </p>
        ) : activeStationVerified ? (
          <p>No hay turno abierto en esta estación.</p>
        ) : (
          <p>No se pudo verificar la estación actual; no se puede confirmar si tiene turno abierto.</p>
        )}
      </div>

      <div className="business-cash-list" aria-label="Cajas abiertas por estación física">
        <h3>Otros turnos abiertos</h3>
        {visibleSessions.map((session) => {
          const age = getCashSessionAge(getOpenedAt(session));
          const isStaff = isStaffCashSession(session);
          const type = isStaff ? 'Staff' : 'Admin';
          const sessionId = session.id || session.cash_session_id;
          const sessionStationId = getStationIdentity(session);
          const sameStation = Boolean(activeStationId && sessionStationId
            && areCashStationsEquivalent(sessionStationId, activeStationId));
          const stationRelationship = sameStation
            ? 'Misma estación · otro turno'
            : activeStationVerified && sessionStationId
              ? 'Otra estación'
              : 'Relación de estación no verificada';
          const isAttentionTarget = Boolean(attentionSessionId && String(sessionId) === String(attentionSessionId));
          const needsReview = age.level === 'important' || age.level === 'review';
          const ageLabel = age.level === 'important'
            ? 'Requiere revisión · ' + age.label
            : age.level === 'review'
              ? 'Revisión prioritaria · ' + age.durationLabel
              : age.label;
          return (
            <article
              key={sessionId}
              id={getCashSessionAttentionDomId(sessionId)}
              tabIndex={isAttentionTarget ? -1 : undefined}
              className={[
                'business-cash-session',
                needsReview ? 'business-cash-session--needs-review' : '',
                age.level === 'review' ? 'business-cash-session--review' : '',
                isAttentionTarget ? 'business-cash-session--attention-target' : ''
              ].filter(Boolean).join(' ')}
            >
              <div>
                <strong>{stationRelationship}</strong>
                <span className="business-cash-session-meta">{getCashSessionStationLabel(session)}</span>
                <span className="business-cash-session-meta"><UserRound size={13} aria-hidden="true" />{type}</span>
                <span className="business-cash-session-meta">Responsable: {getResponsibleName(session)}</span>
                <span className="business-cash-session-meta">Abierta: {formatOpenedAt(getOpenedAt(session), businessTimezone)}</span>
              </div>
              <div className="business-cash-session-value">
                <strong>{formatMoney(getExpectedCash(session))}</strong>
                <span>Efectivo esperado</span>
                <span>Estado: Abierta</span>
                <span className={['business-cash-age', 'business-cash-age--' + age.level].join(' ')} title={age.detail || age.label}>
                  {age.level !== 'normal' && <AlertTriangle size={13} aria-hidden="true" />}
                  <Clock3 size={13} aria-hidden="true" />{ageLabel}
                </span>
              </div>
              {onReviewSession && (
                <button type="button" className="business-cash-review" onClick={() => onReviewSession(session)} disabled={isReadOnly}>
                  {isReadOnly ? 'Sin conexión' : 'Revisar'}
                </button>
              )}
            </article>
          );
        })}
        {visibleSessions.length === 0 && (
          <p className="business-cash-empty"><UsersRound size={17} aria-hidden="true" />
            {currentStationSession ? 'No hay otros turnos abiertos para mostrar.' : 'No hay turnos abiertos en este momento.'}
          </p>
        )}
      </div>
    </section>
  );
};

export default CajaBusinessCashSummary;
