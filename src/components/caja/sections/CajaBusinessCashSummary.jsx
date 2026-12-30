import { AlertTriangle, Building2, Clock3, UserRound, UsersRound } from 'lucide-react';
import { Money } from '../../../utils/moneyMath';
import { formatCurrencyMXN } from '../../../utils/formatCurrencyMXN';
import {
  buildBusinessCashSummary,
  getCashSessionAge,
  getCashSessionStationLabel,
  isStaffCashSession
} from '../../../services/cash/businessCashSummary';
import { resolveExpectedCashAmount } from '../../../services/cajaProjection';
import { getCashSessionAttentionDomId } from '../../../services/cash/cashSessionAgeAttention';
import { areCashStationsEquivalent, isCanonicalCashStation, isLocalStationKey } from '../../../services/cash/cashStation';
import BusinessInstantValue from '../BusinessInstantValue';

const formatMoney = (value) => {
  if (value === null || value === undefined || value === '') return 'No disponible';
  try {
    return formatCurrencyMXN(Money.toNumber(value), 'No disponible');
  } catch {
    return 'No disponible';
  }
};

const getResponsibleName = (session = {}) => {
  const value = [
    session.responsible_name,
    session.responsibleName,
    session.responsable_apertura,
    session.staff_display_name,
    session.staffDisplayName
  ].find((candidate) => typeof candidate === 'string' && candidate.trim());
  return value?.trim() || 'No disponible';
};

const getOpenedAt = (session = {}) => session.opened_at || session.fecha_apertura;

const formatOpenedAt = (value, timeZone) => {
  return (
    <BusinessInstantValue
      value={value}
      timeZone={timeZone}
      missingText="Fecha de apertura no disponible"
      invalidText="Fecha de apertura inválida"
      futureText="Fecha de apertura inconsistente"
    />
  );
};

const getExpectedCash = (session = {}) => resolveExpectedCashAmount(session);

const getStationIdentity = (session = {}) => [
  session.cashStationId,
  session.cash_station_id,
  session.localStationKey,
  session.local_station_key,
  session.metadata?.cashStationId,
  session.metadata?.cash_station_id
].find((value) => isCanonicalCashStation(value) || isLocalStationKey(value)) || null;

const getSessionId = (session = {}) => session.id || session.cash_session_id || null;

const CashSessionCard = ({
  session,
  stationRelationship,
  businessTimezone,
  isReadOnly,
  onReviewSession,
  attentionSessionId,
  isCurrentSession = false
}) => {
  const age = getCashSessionAge(getOpenedAt(session));
  const type = isStaffCashSession(session) ? 'Staff' : 'Administrador';
  const sessionId = getSessionId(session);
  const isAttentionTarget = Boolean(attentionSessionId && String(sessionId) === String(attentionSessionId));
  const needsReview = age.level === 'important' || age.level === 'review';
  const ageLabel = age.message || age.label;
  const ageExplanation = needsReview
    ? `Este recordatorio se debe a la antigüedad del turno; por sí solo no indica un descuadre.${age.level === 'review'
      ? ' Te recomendamos revisar el turno y realizar el corte cuando corresponda.'
      : ''}`
    : null;
  const expectedCash = getExpectedCash(session);
  const expectedCashLabel = expectedCash.status === 'conflicting'
    ? 'Datos contradictorios'
    : expectedCash.status === 'available'
      ? formatMoney(expectedCash.amount)
      : 'No disponible';

  return (
    <article
      key={sessionId || session.id}
      id={getCashSessionAttentionDomId(sessionId) || undefined}
      tabIndex={isAttentionTarget ? -1 : undefined}
      className={[
        'business-cash-session',
        isCurrentSession ? 'business-cash-session--current' : '',
        needsReview ? 'business-cash-session--needs-review' : '',
        age.level === 'review' ? 'business-cash-session--review' : '',
        isAttentionTarget ? 'business-cash-session--attention-target' : ''
      ].filter(Boolean).join(' ')}
    >
      <div className="business-cash-session-identity">
        <strong>{stationRelationship}</strong>
        <dl className="business-cash-session-details">
          <div>
            <dt>Estación</dt>
            <dd>{getCashSessionStationLabel(session)}</dd>
          </div>
          <div>
            <dt>Tipo de actor</dt>
            <dd><UserRound size={13} aria-hidden="true" />{type}</dd>
          </div>
          <div>
            <dt>Responsable</dt>
            <dd>{getResponsibleName(session)}</dd>
          </div>
          <div>
            <dt>Fecha y hora de apertura</dt>
            <dd>{formatOpenedAt(getOpenedAt(session), businessTimezone)}</dd>
          </div>
        </dl>
      </div>
      <div className="business-cash-session-value">
        <strong>{expectedCashLabel}</strong>
        <span className="business-cash-session-value__label">Efectivo esperado</span>
        <span className="business-cash-session-value__source">
          {expectedCash.status === 'conflicting'
            ? 'Importes de la sesión no coinciden'
            : expectedCash.status !== 'available'
              ? 'Importe Cloud no disponible'
              : isReadOnly
                ? 'Último estado disponible · pendiente de verificación'
                : 'Fuente Cloud'}
        </span>
        <span>Estado: Abierta</span>
        <span className={['business-cash-age', `business-cash-age--${age.level}`].join(' ')} title={age.detail || age.label}>
          <Clock3 size={13} aria-hidden="true" />{ageLabel}
        </span>
      </div>
      {ageExplanation && <p className="business-cash-age-explanation">{ageExplanation}</p>}
      {onReviewSession && (
        <button type="button" className="business-cash-review" onClick={() => onReviewSession(session)} disabled={isReadOnly}>
          {isReadOnly ? 'Sin conexión' : 'Revisar'}
        </button>
      )}
    </article>
  );
};

const CajaBusinessCashSummary = ({
  adminOpenSessions = [],
  coverage = false,
  cajaActual = null,
  onReviewSession = null,
  isReadOnly = false,
  attentionSessionId = null,
  currentStationId = null,
  currentStationIdentityVerified = false,
  businessTimezone = null
}) => {
  const { sessions, openCount, otherAdminCount, expectedCashTotal, expectedCashStatus } =
    buildBusinessCashSummary(adminOpenSessions, cajaActual);
  const trustedSessions = sessions.filter((session) => !session.cashIdentityConflict);
  const withheldIdentityCount = sessions.length - trustedSessions.length;
  const complete = coverage && !isReadOnly && expectedCashStatus === 'confirmed';
  const currentSessionId = getSessionId(cajaActual || {});
  const currentActorSession = currentSessionId
    ? trustedSessions.find((session) => String(getSessionId(session)) === String(currentSessionId)) || null
    : null;
  const activeStationId = currentStationId || getStationIdentity(currentActorSession || cajaActual || {});
  const activeStationVerified = Boolean(
    activeStationId && (
      currentStationIdentityVerified
      || isCanonicalCashStation(activeStationId)
      || isLocalStationKey(activeStationId)
    )
  );
  const currentActorSessionId = getSessionId(currentActorSession || {});
  const visibleSessions = trustedSessions.filter((session) => (
    !currentActorSessionId || String(getSessionId(session)) !== String(currentActorSessionId)
  ));
  const sessionsAtStation = activeStationId
    ? trustedSessions.filter((session) => (
      getStationIdentity(session)
      && areCashStationsEquivalent(getStationIdentity(session), activeStationId)
    ))
    : [];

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
        {(coverage || openCount > 0) && <span className="items-count">
          {openCount} {openCount === 1 ? 'turno abierto' : 'turnos abiertos'}
        </span>}
      </div>

      <div className="business-cash-total">
        <span>Efectivo esperado del negocio</span>
        <strong>{complete
          ? openCount ? formatMoney(expectedCashTotal) : 'Sin cajas abiertas'
          : 'Total no disponible'}</strong>
        <small>{complete ? 'Según los turnos abiertos de la consulta.'
          : expectedCashStatus === 'conflicting' ? 'Datos contradictorios entre consultas.'
            : 'Información incompleta o pendiente de verificación. Solo se muestran los turnos recibidos.'}</small>
      </div>

      {withheldIdentityCount > 0 && (
        <div className="cash-opening-notice cash-opening-notice--warning" role="status">
          <AlertTriangle size={18} aria-hidden="true" />
          <p>{withheldIdentityCount} turno{withheldIdentityCount === 1 ? '' : 's'} quedó{withheldIdentityCount === 1 ? '' : 'ron'} oculto por una identidad contradictoria.</p>
        </div>
      )}

      {otherAdminCount > 0 && (
        <div className="cash-opening-notice cash-opening-notice--warning" role="status">
          <AlertTriangle size={18} aria-hidden="true" />
          <p>
            Tienes {otherAdminCount} otra{otherAdminCount === 1 ? '' : 's'} caja administrativa
            {otherAdminCount === 1 ? '' : 's'} abierta{otherAdminCount === 1 ? '' : 's'}. Cada caja mantiene su efectivo por separado.
          </p>
        </div>
      )}

      {(coverage || openCount > 0) && !currentActorSession && (
        <div className="business-cash-current-station" role="status">
          <strong>Esta estación</strong>
          {activeStationVerified
            ? sessionsAtStation.length > 0
              ? <p>Hay {sessionsAtStation.length} {sessionsAtStation.length === 1 ? 'turno abierto' : 'turnos abiertos'} en esta estación. Cada sesión se muestra por separado.</p>
              : coverage && <p>No hay sesiones abiertas vinculadas a esta estación. Las sesiones sin relación verificada se muestran aparte.</p>
            : <p>No se pudo verificar la estación actual. Los turnos se muestran individualmente, sin atribuirlos a ella.</p>}
        </div>
      )}

      {currentActorSession && (
        <CashSessionCard
          session={currentActorSession}
          stationRelationship="Mi turno"
          businessTimezone={businessTimezone}
          isReadOnly={isReadOnly}
          onReviewSession={onReviewSession}
          attentionSessionId={attentionSessionId}
          isCurrentSession
        />
      )}

      <div className="business-cash-list" aria-label="Cajas abiertas por estación física">
        <h3>{currentActorSession ? 'Otros turnos abiertos' : 'Turnos abiertos'}</h3>
        {visibleSessions.map((session) => {
          const sessionStationId = getStationIdentity(session);
          const sameStation = Boolean(activeStationId && sessionStationId
            && areCashStationsEquivalent(sessionStationId, activeStationId));
          const stationRelationship = sameStation
            ? 'Otro turno en esta estación'
            : activeStationVerified && sessionStationId
              ? 'Otra estación'
              : 'Relación de estación no verificada';
          return (
            <CashSessionCard
              key={getSessionId(session) || session.id}
              session={session}
              stationRelationship={stationRelationship}
              businessTimezone={businessTimezone}
              isReadOnly={isReadOnly}
              onReviewSession={onReviewSession}
              attentionSessionId={attentionSessionId}
            />
          );
        })}
        {coverage && visibleSessions.length === 0 && (
          <p className="business-cash-empty"><UsersRound size={17} aria-hidden="true" />
            {currentActorSession ? 'No hay otros turnos abiertos para mostrar.' : 'No hay turnos abiertos en este momento.'}
          </p>
        )}
      </div>
    </section>
  );
};

export default CajaBusinessCashSummary;
