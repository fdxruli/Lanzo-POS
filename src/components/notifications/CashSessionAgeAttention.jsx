import { useId } from 'react';
import { Clock3 } from 'lucide-react';
import { Money } from '../../utils/moneyMath';
import { formatCurrencyMXN } from '../../utils/formatCurrencyMXN';
import { resolveExpectedCashAmount } from '../../services/cajaProjection';
import { getBusinessInstantPresentation } from '../../utils/businessTime';
import { getCashSessionStationLabel } from '../../services/cash/businessCashSummary';

const getTitle = (count, reviewCount) => {
  if (count === 1) {
    return reviewCount > 0
      ? 'Turno abierto desde hace 3 días o más'
      : 'Turno abierto desde hace más de 24 horas';
  }
  if (reviewCount === count) return `${count} turnos abiertos desde hace 3 días o más`;
  if (reviewCount === 0) return `${count} turnos abiertos desde hace más de 24 horas`;
  return `Hay ${count} turnos abiertos con recordatorios de antigüedad`;
};

const getAgeDescriptions = (count, reviewCount) => {
  const importantCount = Math.max(0, count - reviewCount);
  const descriptions = [];

  if (importantCount > 0) {
    const subject = importantCount === 1
      ? '1 turno abierto desde hace más de 24 horas.'
      : `${importantCount} turnos abiertos desde hace más de 24 horas.`;
    const context = importantCount === 1
      ? 'Este recordatorio se debe al tiempo que lleva abierto el turno. Por sí solo no indica un descuadre. Revisa tu corte cuando corresponda.'
      : 'Este recordatorio se debe al tiempo que llevan abiertos los turnos. Por sí solo no indica un descuadre. Revisa sus cortes cuando corresponda.';
    descriptions.push(`${subject} ${context}`);
  }

  if (reviewCount > 0) {
    const subject = reviewCount === 1
      ? '1 turno abierto desde hace 3 días o más.'
      : `${reviewCount} turnos abiertos desde hace 3 días o más.`;
    const recommendation = reviewCount === 1
      ? 'Te recomendamos revisar este turno y realizar el corte cuando corresponda.'
      : 'Te recomendamos revisar estos turnos y realizar los cortes cuando corresponda.';
    descriptions.push(`${subject} ${recommendation}`);
  }

  return descriptions;
};

const getSessionOpenedAt = (session = {}) => session.opened_at || session.fecha_apertura;

const getResponsibleName = (session = {}) => (
  [
    session.responsible_name,
    session.responsibleName,
    session.responsable_apertura,
    session.staff_display_name,
    session.staffDisplayName
  ].find((value) => typeof value === 'string' && value.trim())?.trim() || 'No disponible'
);

const getExpectedCash = (session = {}) => resolveExpectedCashAmount(session);

const formatExpectedCash = (expected) => expected.status === 'conflicting'
  ? 'Datos contradictorios'
  : expected.status === 'available'
    ? formatCurrencyMXN(Money.toNumber(expected.amount), 'No disponible')
    : 'No disponible';

const CashSessionAgeDetails = ({ agedSession, businessTimezone }) => {
  const session = agedSession?.session || {};
  const presentation = getBusinessInstantPresentation(getSessionOpenedAt(session), businessTimezone);
  const openedAt = presentation.status === 'valid' && presentation.formatted && presentation.dateTime
    ? <time dateTime={presentation.dateTime}>{presentation.formatted}</time>
    : presentation.status === 'missing'
      ? 'Fecha y hora de apertura no disponible'
      : presentation.status === 'future'
        ? 'Fecha de apertura inconsistente'
        : 'Fecha y hora de apertura inválida';
  const ageLabel = agedSession?.age?.durationLabel || agedSession?.age?.label || 'Antigüedad no disponible';

  return (
    <dl className="cash-session-age-attention__session-details">
      <div>
        <dt>Fecha y hora de apertura</dt>
        <dd>{openedAt}</dd>
      </div>
      <div>
        <dt>Antigüedad</dt>
        <dd>{ageLabel}</dd>
      </div>
      <div>
        <dt>Responsable</dt>
        <dd>{getResponsibleName(session)}</dd>
      </div>
      <div>
        <dt>Estación</dt>
        <dd>{getCashSessionStationLabel(session)}</dd>
      </div>
      <div>
        <dt>Efectivo teórico</dt>
        <dd>{formatExpectedCash(getExpectedCash(session))}</dd>
      </div>
    </dl>
  );
};

export default function CashSessionAgeAttention({
  attention,
  onReview,
  className = '',
  businessTimezone = null
}) {
  const titleId = useId();
  const count = Number(attention?.pendingCount || 0);
  const reviewCount = Math.min(count, Number(attention?.reviewCount || 0));
  const descriptions = getAgeDescriptions(count, reviewCount);
  const agedSessions = Array.isArray(attention?.agedSessions) ? attention.agedSessions : [];
  const singleAgedSession = count === 1 && agedSessions.length === 1
    ? agedSessions[0]
    : null;
  const isUnavailable = attention?.status === 'unavailable';

  if (!attention || (!isUnavailable && !(attention.status === 'success' && count > 0))) {
    return null;
  }

  return (
    <section
      className={['cash-session-age-attention', className].filter(Boolean).join(' ')}
      aria-labelledby={titleId}
      role="status"
      data-priority={reviewCount > 0 ? 'recommendation' : 'information'}
    >
      <div className="cash-session-age-attention__heading">
        <span className="cash-session-age-attention__icon" aria-hidden="true">
          <Clock3 size={18} />
        </span>
        <div>
          <p className="cash-session-age-attention__eyebrow">Recordatorio de antigüedad</p>
          <h3 id={titleId}>
            {isUnavailable ? 'Consulta de turnos no disponible' : getTitle(count, reviewCount)}
          </h3>
        </div>
      </div>

      {isUnavailable ? (
        <p>No se pudo verificar el estado de Caja. Vuelve a consultar cuando Caja esté disponible.</p>
      ) : (
        <>
          {descriptions.map((description) => <p key={description}>{description}</p>)}
          {singleAgedSession && (
            <CashSessionAgeDetails
              agedSession={singleAgedSession}
              businessTimezone={businessTimezone}
            />
          )}
          <div className="cash-session-age-attention__actions">
            <button
              type="button"
              className="ui-button ui-button--secondary"
              onClick={onReview}
              disabled={!onReview}
            >
              Revisar cajas
            </button>
          </div>
        </>
      )}
    </section>
  );
}
