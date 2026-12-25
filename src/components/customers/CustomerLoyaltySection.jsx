import { useEffect, useState } from 'react';
import { actorRuntimeController } from '../../services/auth/actorRuntimeController';
import { getLoyaltyCustomerSummary } from '../../services/salesCloud/loyaltyWalletRepository';
import { formatMoneyValue, normalizeMoney } from '../../services/customerMessaging';
import { getSaleDisplayReference, getSaleIdentityReferences } from '../../services/sales/saleReference';
import './CustomerLoyaltySection.css';

const STATUS_LABELS = Object.freeze({
  draft: 'Borrador',
  active: 'Activo',
  suspended: 'Suspendido',
  closed: 'Cerrado'
});

// The ledger stores positive magnitudes for distinct event types. Signs are
// presentation of the concept, not a reconstruction of the available balance.
const EVENT_PRESENTATION = Object.freeze({
  earn: { label: 'Acumulación', direction: 'in' },
  redeem: { label: 'Canje', direction: 'out' },
  expiry: { label: 'Vencimiento', direction: 'out' },
  issuance_reversal: { label: 'Cancelación de recompensa', direction: 'out' },
  redemption_restitution: { label: 'Restitución de canje', direction: 'in' },
  deficit: { label: 'Déficit por cancelación', detail: 'Aumenta el déficit' },
  deficit_recovery: { label: 'Recuperación de déficit', detail: 'Reduce el déficit' },
  deficit_reversal: { label: 'Reversión de déficit', detail: 'Aumenta el déficit' },
  restitution_expired: { label: 'Restitución vencida', detail: 'No se acredita al saldo' }
});

const getEventPresentation = (entry) => {
  const type = String(entry?.event_type || '').toLowerCase();
  return Object.hasOwn(EVENT_PRESENTATION, type)
    ? EVENT_PRESENTATION[type]
    : { label: 'Movimiento de monedero' };
};

const formatMoney = (value) => formatMoneyValue(value, { currency: 'MXN' });
const formatDate = (value, options = { dateStyle: 'medium' }) => {
  const date = new Date(value || '');
  return Number.isNaN(date.getTime()) ? null : date.toLocaleString('es-MX', options);
};

const formatMovement = (entry, event) => {
  const normalized = normalizeMoney(entry?.amount);
  if (!normalized.ok || !normalized.amount.gt(0)) {
    return { text: 'Importe no disponible', direction: null };
  }
  const direction = event.direction || null;
  const sign = direction === 'in' ? '+' : direction === 'out' ? '-' : '';
  return { text: `${sign}${formatMoney(entry.amount)} MXN`, direction };
};

const saleReferenceForEntry = (entry, sales = []) => {
  const saleId = entry?.source_sale_id;
  if (!saleId) return null;
  // Only sale rows already supplied by the authorized history can resolve a
  // folio. getSaleDisplayReference can fall back to an internal ID; don't show
  // that fallback as a commercial reference or guess by amount or date.
  const references = new Set();
  for (const sale of sales) {
    const identities = getSaleIdentityReferences(sale);
    if (!identities.some((reference) => reference === String(saleId))) continue;
    const display = getSaleDisplayReference(sale);
    if (display && !identities.some((id) => id.toLowerCase() === display.toLowerCase())) {
      references.add(display);
    }
  }
  return references.size === 1 ? references.values().next().value : null;
};

const queryErrorMessage = () => {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return 'Sin conexión. El saldo no está disponible; conéctate y vuelve a intentar.';
  }
  return 'No se pudo consultar el monedero. El saldo no está disponible; vuelve a intentar.';
};

export default function CustomerLoyaltySection({ customer, licenseKey, actor, context, canRead, sales = [] }) {
  const [state, setState] = useState({ loading: true, summary: null, error: false });
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    if (!canRead || !customer?.id || actor?.status !== 'granted') {
      setState({ loading: false, summary: null, error: false });
      return undefined;
    }

    let active = true;
    let handle;
    try {
      handle = actorRuntimeController.capture();
    } catch {
      setState({ loading: false, summary: null, error: true });
      return () => { active = false; };
    }

    setState({ loading: true, summary: null, error: false });
    getLoyaltyCustomerSummary({ licenseKey, customerId: customer.id, actorHandle: handle })
      .then((summary) => {
        handle.assertCurrent();
        if (!active) return;
        if (summary?.success !== true) throw new Error('LOYALTY_SUMMARY_FAILED');
        setState({ loading: false, summary, error: false });
      })
      .catch(() => {
        if (!active) return;
        try { handle.assertCurrent(); } catch { return; }
        setState({ loading: false, summary: null, error: true });
      });

    return () => { active = false; };
  }, [actor?.status, canRead, context, customer?.id, licenseKey, retryCount]);

  if (!canRead) return null;

  const summary = state.summary;
  const entries = Array.isArray(summary?.entries) ? summary.entries : [];
  const status = String(summary?.program_status || '').toLowerCase();
  const statusLabel = STATUS_LABELS[status] || 'No disponible';

  return (
    <section className="history-toolbar history-ledger-toolbar" aria-labelledby="customer-loyalty-title">
      <div className="history-ledger-content">
        <h3 id="customer-loyalty-title" className="history-ledger-title">Monedero de farmacia</h3>
        {state.loading ? <p role="status">Consultando monedero de {customer?.name || 'este cliente'}…</p> : null}
        {state.error ? <p role="alert">{queryErrorMessage()} <button type="button" onClick={() => setRetryCount((count) => count + 1)}>Reintentar consulta del monedero</button></p> : null}
        {summary && <>
          <p>Estado del programa: <strong>{statusLabel}</strong>{summary.available === false ? ' · No disponible para canje' : ''}</p>
          <p>Saldo disponible: <strong>{formatMoney(summary.spendable_balance ?? 0)} MXN</strong></p>
          <p>Déficit: <strong>{formatMoney(summary.deficit_balance ?? 0)} MXN</strong></p>
          {summary.next_expiry_at && formatDate(summary.next_expiry_at, { dateStyle: 'medium' }) && <p>Próximo vencimiento: {formatDate(summary.next_expiry_at, { dateStyle: 'medium' })}</p>}
          {entries.length > 0 ? <>
            <h4 className="history-ledger-title">Movimientos recientes (hasta 50)</h4>
            <p className="wallet-movement-note">Los importes corresponden a cada concepto; no representan el cambio neto del saldo disponible.</p>
            <div className="history-ledger-list" role="region" aria-label="Movimientos recientes del monedero" tabIndex={0}>
              {entries.map((entry, index) => {
                const saleReference = saleReferenceForEntry(entry, sales);
                const event = getEventPresentation(entry);
                const movement = formatMovement(entry, event);
                const key = `${entry.reference_entry_id || entry.source_sale_id || entry.event_type || 'entry'}-${entry.created_at || index}-${index}`;
                return <article className="history-item-header history-ledger-row wallet-movement-row" key={key}>
                  <div className="info-col">
                    <div className="info-top"><span className="badge wallet-movement-kind">{event.label}</span></div>
                    {event.detail && <div className="info-sub">{event.detail}</div>}
                    <div className="info-sub">Fecha: {formatDate(entry.created_at) || 'No disponible'}{entry.expires_at && formatDate(entry.expires_at, { dateStyle: 'medium' }) ? ` · Vence ${formatDate(entry.expires_at, { dateStyle: 'medium' })}` : ''}</div>
                    {saleReference ? <div className="info-sub wallet-movement-reference">Venta: {saleReference}</div> : entry.source_sale_id ? <div className="info-sub">Folio no disponible en esta vista</div> : null}
                  </div>
                  <div className={`amount-col wallet-movement-amount${movement.direction === 'in' ? ' wallet-movement-amount--in' : ''}`}>{movement.text}</div>
                </article>;
              })}
            </div>
          </> : <p>Sin movimientos de monedero en los registros recientes disponibles.</p>}
        </>}
      </div>
    </section>
  );
}
