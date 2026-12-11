import { History, ShieldAlert } from 'lucide-react';
import { Money } from '../../../utils/moneyMath';
import { formatCurrencyMXN } from '../../../utils/formatCurrencyMXN';
import { formatBusinessInstant } from '../../../utils/businessTime';
import { getOpeningDeviceLabel } from '../../../services/cash/cashDeviceLabel';

const formatDate = (value, timeZone) => {
  if (value === null || value === undefined || value === '') return 'Fecha de apertura no disponible';
  if (!Number.isFinite(Date.parse(value))) return 'Fecha de apertura inválida';
  return formatBusinessInstant(value, timeZone) || 'Fecha de apertura inválida';
};

export default function CajaLegacyCashTransition({ sessions = [], isReadOnly = false, onAdopt, onReview, businessTimezone = null }) {
  if (!sessions.length) return null;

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
        {sessions.map((session) => (
          <article key={session.id} className="caja-history-item">
            <div>
              <strong>{session.responsible_name || 'Administrador'} · {formatCurrencyMXN(Money.toNumber(session.expected_cash_total || 0))}</strong>
              <small>Abierta: {formatDate(session.opened_at, businessTimezone)} · Dispositivo original: {getOpeningDeviceLabel(session)}</small>
            </div>
            <div className="ui-section__actions">
              <button type="button" className="ui-button ui-button--secondary btn btn-secondary" onClick={() => onReview?.(session)}>
                <History size={16} aria-hidden="true" /> Revisar
              </button>
              <button type="button" className="ui-button ui-button--primary btn btn-primary" disabled={isReadOnly} onClick={() => onAdopt?.(session)}>
                Continuar esta caja
              </button>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
