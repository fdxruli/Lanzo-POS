import { useEffect, useState } from 'react';
import { actorRuntimeController } from '../../services/auth/actorRuntimeController';
import { getLoyaltyCustomerSummary } from '../../services/salesCloud/loyaltyWalletRepository';
import { formatMoneyValue, isDisplayReference, normalizeMoney } from '../../services/customerMessaging';
import { getSaleIdentityReferences } from '../../services/sales/saleReference';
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

// source_sale_id is a foreign key to the canonical Cloud sale. Reports can
// remap id to the local ID while retaining cloudSaleId; credit rows use id.
// Never infer this relationship from a display folio or a metadata alias.
const identityText = (value) => typeof value === 'string' || typeof value === 'number'
  ? String(value).trim()
  : '';
const uniqueIdentities = (values) => [...new Set(values.map(identityText).filter(Boolean))];

const canonicalSaleIdentity = (sale) => {
  const cloud = uniqueIdentities([sale.cloudSaleId, sale.cloud_sale_id, sale.sale_id]);
  const local = uniqueIdentities([sale.localSaleId, sale.local_sale_id, sale.local_id]);
  const id = identityText(sale.id);
  const saleId = identityText(sale.saleId);
  if (cloud.length > 1 || local.length > 1) return null;
  const canonical = cloud[0] || id;
  if (!canonical || [id, saleId].some((alias) => alias && alias !== canonical && alias !== local[0])) return null;
  return { canonical, local: local[0] || null };
};

// POS folios follow format_pos_operational_folio_v1: business prefix (up to
// 12), terminal (up to 4) and numeric sequence (padding up to 12). Cloud uses
// V-sequence; F-sequence is the legacy financial presentation. Reject other
// strings rather than displaying unverified or technical references.
const OPERATIONAL_FOLIO = /^[A-Z0-9ÁÉÍÓÚÜÑ]{1,12}-[A-Z0-9]{1,4}-[0-9]{1,12}$/iu;
const FINANCIAL_FOLIO = /^(?:V|F)-[0-9]{1,12}$/i;

const OPERATIONAL_FIELDS = ['posFolio', 'pos_folio', 'operationalFolio', 'operational_folio'];
const FINANCIAL_FIELDS = [
  ['folio'],
  ['cloudFolio', 'cloud_folio'],
  ['localFolio', 'local_folio']
];

const saleReferenceForEntry = (entry, sales = []) => {
  const source = identityText(entry?.source_sale_id);
  if (!source) return null;
  const rowIdentities = (sale) => uniqueIdentities([...getSaleIdentityReferences(sale), sale.local_id]);
  const matching = sales.filter((sale) => sale && rowIdentities(sale).includes(source));
  if (!matching.length) return null;

  const identities = matching.map(canonicalSaleIdentity);
  if (identities.some((identity) => !identity || identity.canonical !== source)) return null;
  if (uniqueIdentities(identities.map((identity) => identity.local)).length > 1) return null;

  const technicalIds = new Set(matching.flatMap(rowIdentities).map((id) => id.toLowerCase()));
  const collect = (fields, pattern) => new Set(matching.flatMap((sale) => fields.map((field) => sale[field]))
    .filter((value) => typeof value === 'string')
    .map((value) => value.trim())
    .filter((folio) => pattern.test(folio) && isDisplayReference(folio) && !technicalIds.has(folio.toLowerCase())));

  // Apply the shared sale-display priority across all proven projections,
  // not separately to each row. Accept legacy operational-shaped folios in
  // financial fields only if no explicit POS folio exists.
  const ranks = [
    [OPERATIONAL_FIELDS, OPERATIONAL_FOLIO],
    [FINANCIAL_FIELDS.flat(), OPERATIONAL_FOLIO],
    ...FINANCIAL_FIELDS.map((fields) => [fields, FINANCIAL_FOLIO])
  ];
  for (const [fields, pattern] of ranks) {
    const references = collect(fields, pattern);
    if (references.size > 1) return null;
    if (references.size === 1) return references.values().next().value;
  }
  return null;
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
