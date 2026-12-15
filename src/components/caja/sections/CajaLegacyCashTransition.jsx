import { History, ShieldAlert } from 'lucide-react';
import { Money } from '../../../utils/moneyMath';
import { formatCurrencyMXN } from '../../../utils/formatCurrencyMXN';
import BusinessInstantValue from '../BusinessInstantValue';
import { getOpeningDeviceLabel } from '../../../services/cash/cashDeviceLabel';

const formatDate = (value, timeZone) => {
  return (
    <BusinessInstantValue
      value={value}
      timeZone={timeZone}
      missingText="Fecha de apertura no disponible"
      invalidText="Fecha de apertura inválida"
      futureText="Fecha de apertura futura"
    />
  );
};

export default function CajaLegacyCashTransition({
  sessions = [],
  pendingAdoptions = [],
  isReadOnly = false,
  isAdopting = false,
  onAdopt,
  onRecover,
  onReview,
  businessTimezone = null
}) {
  if (!sessions.length && !pendingAdoptions.length) return null;
  const visibleSessionIds = new Set(sessions.map((session) => String(session.id)));
  const hiddenPendingAdoptions = pendingAdoptions.filter((item) => !visibleSessionIds.has(String(item.cashSessionId)));

  return (
    <section className="ui-card ui-card--compact caja-card" aria-labelledby="legacy-cash-transition-title">
      <div className="caja-opening-heading">
        <span className="caja-opening-icon" aria-hidden="true"><ShieldAlert size={24} /></span>
        <div>
          <p className="section-eyebrow">Transición de identidad</p>
          <h2 id="legacy-cash-transition-title">Encontramos cajas administrativas anteriores</h2>
        </div>
      </div>
      <p>No se combinarán automáticamente. Elige una caja para continuarla con tu identidad actual o revísala antes de cerrarla.</p>
      <div className="caja-history-list">
        {sessions.map((session) => {
          const pending = pendingAdoptions.find((item) => String(item.cashSessionId) === String(session.id));
          const canRecover = pending?.canRecover === true;
          return (
            <article key={session.id} className="caja-history-item">
              <div>
                <strong>{session.responsible_name || 'Administrador'} · {formatCurrencyMXN(Money.toNumber(session.expected_cash_total || 0))}</strong>
                <small>Abierta: {formatDate(session.opened_at, businessTimezone)} · Dispositivo original: {getOpeningDeviceLabel(session)}</small>
              </div>
              <div className="ui-section__actions">
                <button type="button" className="ui-button ui-button--secondary btn btn-secondary" onClick={() => onReview?.(session)}>
                  <History size={16} aria-hidden="true" /> Revisar
                </button>
                <button
                  type="button"
                  className="ui-button ui-button--primary btn btn-primary"
                  disabled={isReadOnly || isAdopting || (Boolean(pending) && !canRecover)}
                  onClick={() => (pending ? onRecover?.(session) : onAdopt?.(session))}
                >
                  {pending ? (canRecover ? 'Verificar resultado pendiente' : 'Adopción pendiente') : 'Continuar esta caja'}
                </button>
              </div>
            </article>
          );
        })}
        {hiddenPendingAdoptions.map((pending) => (
          <article key={`pending-adoption:${pending.cashSessionId}`} className="caja-history-item">
            <div>
              <strong>Transición de identidad pendiente</strong>
              <small>
                {pending.canRecover
                  ? (pending.projectionPending
                    ? 'Cloud confirmó la transición; el recibo durable está listo para reproyectarse.'
                    : 'La operación conserva su clave y puede verificarse con la misma solicitud.')
                  : 'La verificación requiere la autoridad, dispositivo y estación que iniciaron la transición.'}
              </small>
            </div>
            <div className="ui-section__actions">
              <button
                type="button"
                className="ui-button ui-button--primary btn btn-primary"
                disabled={isReadOnly || isAdopting || !pending.canRecover}
                onClick={() => onRecover?.({ id: pending.cashSessionId, server_version: null })}
              >
                {pending.canRecover ? 'Verificar resultado pendiente' : 'Adopción pendiente'}
              </button>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
