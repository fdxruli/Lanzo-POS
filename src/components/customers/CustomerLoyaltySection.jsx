import { useEffect, useState } from 'react';
import { actorRuntimeController } from '../../services/auth/actorRuntimeController';
import { getLoyaltyCustomerSummary } from '../../services/salesCloud/loyaltyWalletRepository';
import { formatMoneyValue } from '../../services/customerMessaging';
import { getSaleDisplayReference, getSaleIdentityReferences } from '../../services/sales/saleReference';

const STATUS_LABELS = Object.freeze({
  draft: 'Borrador',
  active: 'Activo',
  suspended: 'Suspendido',
  closed: 'Cerrado'
});

const EVENT_LABELS = Object.freeze({
  earn: 'Acumulación',
  redeem: 'Canje',
  expiry: 'Vencimiento',
  issuance_reversal: 'Cancelación de recompensa',
  redemption_restitution: 'Restitución de canje',
  deficit: 'Déficit por cancelación',
  deficit_recovery: 'Recuperación de déficit',
  deficit_reversal: 'Reversión de déficit',
  restitution_expired: 'Restitución vencida'
});

const formatMoney = (value) => formatMoneyValue(value, { currency: 'MXN' });
const formatDate = (value, options = { dateStyle: 'medium' }) => {
  const date = new Date(value || '');
  return Number.isNaN(date.getTime()) ? null : date.toLocaleString('es-MX', options);
};

const saleReferenceForEntry = (entry, sales = []) => {
  const saleId = entry?.source_sale_id;
  if (!saleId) return null;
  const sale = sales.find((candidate) => getSaleIdentityReferences(candidate)
    .some((reference) => String(reference) === String(saleId)));
  return sale ? getSaleDisplayReference(sale) || null : null;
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
            <div className="history-ledger-list" role="region" aria-label="Movimientos recientes del monedero" tabIndex={0}>
              {entries.map((entry, index) => {
                const saleReference = saleReferenceForEntry(entry, sales);
                const key = `${entry.reference_entry_id || entry.source_sale_id || entry.event_type || 'entry'}-${entry.created_at || index}-${index}`;
                return <article className="history-item-header history-ledger-row" key={key}>
                  <div className="info-col">
                    <div className="info-top"><span className="badge badge-fiado">{EVENT_LABELS[String(entry.event_type || '').toLowerCase()] || 'Movimiento de monedero'}</span></div>
                    <div className="info-sub">Fecha: {formatDate(entry.created_at) || 'No disponible'}{entry.expires_at && formatDate(entry.expires_at, { dateStyle: 'medium' }) ? ` · Vence ${formatDate(entry.expires_at, { dateStyle: 'medium' })}` : ''}</div>
                    {saleReference && <div className="info-sub">Venta: {saleReference}</div>}
                  </div>
                  <div className="amount-col">{formatMoney(entry.amount)} MXN</div>
                </article>;
              })}
            </div>
          </> : <p>Sin movimientos de monedero en los registros recientes disponibles.</p>}
        </>}
      </div>
    </section>
  );
}
