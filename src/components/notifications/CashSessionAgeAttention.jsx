import { useId } from 'react';
import { Clock3 } from 'lucide-react';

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

export default function CashSessionAgeAttention({
  attention,
  onReview,
  className = ''
}) {
  const titleId = useId();
  const count = Number(attention?.pendingCount || 0);
  const reviewCount = Math.min(count, Number(attention?.reviewCount || 0));
  const descriptions = getAgeDescriptions(count, reviewCount);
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
