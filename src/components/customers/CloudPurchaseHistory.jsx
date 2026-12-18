import { useEffect, useMemo, useRef, useState } from 'react';
import { useAppStore } from '../../store/useAppStore';
import { actorRuntimeController } from '../../services/auth/actorRuntimeController';
import { useActorRuntimeSnapshot } from '../../services/auth/useActorRuntimeSnapshot';
import { canReadSalesReports, getSalesFinalHistoryScope } from '../../services/auth/salesPermissionPolicy';
import { customerCreditRepository } from '../../services/customerCredit/customerCreditRepository';
import { salesCloudRepository } from '../../services/salesCloud/salesCloudRepository';
import { reportsRepository } from '../../services/reports/reportsRepository';
import { getSaleDisplayReference, getSaleIdentityReferences } from '../../services/sales/saleReference';
import { formatMoneyValue, isCreditPaymentMethod, normalizeMoney } from '../../services/customerMessaging';
import { getLicenseKeyFromDetails } from '../../services/sync/syncConstants';

const DAY = 86400000;
const PAGE_SIZE = 500;
const cancelled = (sale) => ['cancelled', 'canceled', 'reversed'].includes(String(sale.status || '').toLowerCase()) || Boolean(sale.cancelledAt || sale.cancelled_at || sale.cancellationId || sale.cancellation_id);
const matching = (a, b) => {
  const refs = new Set(getSaleIdentityReferences(a));
  return getSaleIdentityReferences(b).some((ref) => refs.has(ref));
};
const money = (value) => formatMoneyValue(value);
const ledgerTypeLabel = (type) => ({
  PAYMENT: 'Abono',
  CHARGE: 'Cargo por fiado',
  CANCEL_CHARGE: 'Ajuste de cancelación',
  REFUND: 'Devolución',
  INITIAL_BALANCE: 'Saldo inicial'
})[String(type || '').toUpperCase()] || 'Movimiento de crédito';
const loyaltyTypeLabel = (type) => ({
  earn: 'Recompensa', redeem: 'Canje', expiry: 'Vencimiento',
  issuance_reversal: 'Ajuste de recompensa', redemption_restitution: 'Restitución de canje',
  deficit: 'Déficit por cancelación', deficit_recovery: 'Recuperación de déficit',
  deficit_reversal: 'Reversión de déficit', restitution_expired: 'Restitución vencida'
})[String(type || '').toLowerCase()] || 'Movimiento de monedero';
const hasPositiveAmount = (value) => {
  const normalized = normalizeMoney(value);
  return normalized.ok && normalized.amount.gt(0);
};
const isCreditBalanceReconciled = (summary, row) => (
  summary?.sale_allocation_status === 'reconciled'
  && row?.credit_allocation_status === 'reconciled'
  && normalizeMoney(row?.current_balance_due).ok
);
const knownSaleForId = (sales, id) => sales.find((sale) => (
  getSaleIdentityReferences(sale).some((reference) => String(reference) === String(id))
)) || null;

// Only verified RPC pages may contribute to a customer's history. Offset
// pagination is not a snapshot; a changed count or overlapping pages signals
// that this period must be retried rather than reported as complete.
const validatePage = (result, request, customerId, requestedScope, previous) => {
  const raw = result?.raw;
  const invalid = () => { throw new Error('REPORT_INVALID_PAGE'); };
  if (result?.success !== true || raw?.success !== true || !Array.isArray(raw.rows)
      || !Array.isArray(result.rows) || raw.rows.length !== result.rows.length) invalid();
  const scope = raw.scope === 'self' ? 'mine' : raw.scope;
  if (!['mine', 'license'].includes(scope) || (requestedScope === 'mine' && scope !== 'mine')
      || (previous && previous.scope !== scope)) invalid();
  const range = raw.date_range;
  if (!range || new Date(range.date_from).getTime() !== new Date(request.from).getTime()
      || new Date(range.date_to).getTime() !== new Date(request.to).getTime()) invalid();
  const { offset, limit, total_count: count, has_more: more } = raw;
  if (!Number.isSafeInteger(offset) || offset !== request.offset || !Number.isSafeInteger(limit)
      || limit < 1 || limit > PAGE_SIZE || !Number.isSafeInteger(count) || count < 0
      || typeof more !== 'boolean' || offset > count || raw.rows.length > limit
      || raw.rows.length !== Math.min(limit, count - offset)
      || more !== (offset + limit < count)) invalid();
  const pageRefs = new Set();
  for (const [index, row] of raw.rows.entries()) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || !result.rows[index] || typeof result.rows[index] !== 'object') invalid();
    const refs = getSaleIdentityReferences(row);
    const customerIds = [row.customer_id, row.customerId].filter((id) => id !== null && id !== undefined);
    if (!refs.length || !matching(row, result.rows[index]) || !customerIds.length || customerIds.some((id) => String(id) !== String(customerId))
        || refs.some((ref) => pageRefs.has(ref))) invalid();
    refs.forEach((ref) => pageRefs.add(ref));
  }
  if (request.offset > 0) {
    if (!previous || previous.from !== request.from || previous.to !== request.to
        || previous.nextOffset !== offset) invalid();
    if (previous.count !== count || [...pageRefs].some((ref) => previous.refs.has(ref))) {
      throw new Error('REPORT_PERIOD_CHANGED');
    }
  }
  const refs = new Set(request.offset > 0 ? previous.refs : []);
  pageRefs.forEach((ref) => refs.add(ref));
  return { scope, from: request.from, to: request.to, count, nextOffset: offset + raw.rows.length, refs, more };
};
const lineAmount = (item) => {
  // The server line total includes the recorded discount. Never substitute a catalog price.
  if (item.line_total !== null && item.line_total !== undefined) return item.line_total;
  if (item.lineTotal !== null && item.lineTotal !== undefined) return item.lineTotal;
  if (item.total !== null && item.total !== undefined) return item.total;
  return null;
};
const errorText = (error) => {
  const message = String(error?.message || error || '');
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'Sin conexión. Conéctate y vuelve a intentar.';
  if (/RATE_LIMIT|429/i.test(message)) return 'Demasiadas consultas. Espera unos minutos antes de volver a intentar.';
  if (/REPORT_CACHE_UNAVAILABLE/i.test(message)) return 'Sin conexión o sin acceso al servicio. Vuelve a intentar cuando se restablezca.';
  if (/PERMISSION|FORBIDDEN|UNAUTHORIZED|DENIED|REPORT_SCOPE_UNVERIFIED|403/i.test(message)) return 'No tienes permiso para consultar este historial comercial.';
  return 'No se pudo consultar el historial comercial. Intenta de nuevo.';
};

export default function CloudPurchaseHistory(props) {
  const actor = useActorRuntimeSnapshot();
  const license = useAppStore((state) => state.licenseDetails);
  const business = useAppStore((state) => state.companyProfile);
  // Remount immediately when any authorization or tenant context changes. The child
  // also checks the captured actor before accepting every asynchronous result.
  const context = JSON.stringify([props.show, props.customer?.id, actor.status, actor.actorKey,
    actor.actorId, actor.actorType, actor.sessionId, actor.generation, actor.permissions,
    actor.tenant?.opaqueId, actor.tenant?.databaseName,
    license?.license_id, license?.licenseId, license?.license_key, license?.licenseKey,
    business?.id, business?.business_id]);
  return <CloudHistory key={context} {...props} actor={actor} context={context} />;
}

function CloudHistory({ show, onClose, customer, actor, context, titleId }) {
  const [financial, setFinancial] = useState({ loading: true, summary: null, error: false });
  const [financialRetry, setFinancialRetry] = useState(0);
  const [loyalty, setLoyalty] = useState(null);
  const licenseDetails = useAppStore((state) => state.licenseDetails);
  const [history, setHistory] = useState({ rows: [], loading: false, error: null, queried: false, hasMore: false, uncertain: false, range: null });
  const [filter, setFilter] = useState('all');
  const [expanded, setExpanded] = useState(null);
  const [request, setRequest] = useState(() => {
    const end = new Date();
    return { from: new Date(end.getTime() - 365 * DAY).toISOString(), to: end.toISOString(), offset: 0, sequence: 0 };
  });
  const requestLock = useRef(false);
  const verifiedPage = useRef(null);
  const canRead = canReadSalesReports(actor);
  const scope = getSalesFinalHistoryScope(actor);

  useEffect(() => {
    if (!show || !customer?.id || actor.status !== 'granted') return undefined;
    let active = true;
    let handle;
    try { handle = actorRuntimeController.capture(); } catch { setFinancial({ loading: false, summary: null, error: true }); return undefined; }
    setFinancial({ loading: true, summary: null, error: false });
    customerCreditRepository.getCustomerCreditSummary(customer.id).then((summary) => {
      handle.assertCurrent();
      if (!active) return;
      if (summary?.success !== true) throw new Error('CREDIT_SUMMARY_FAILED');
      setFinancial({ loading: false, summary, error: false });
    }).catch(() => { if (active) { try { handle.assertCurrent(); setFinancial({ loading: false, summary: null, error: true }); } catch { /* stale actor */ } } });
    return () => { active = false; };
  }, [show, customer?.id, actor.status, context, financialRetry]);

  useEffect(() => {
    if (!show || !customer?.id || actor.status !== 'granted' || !canRead) {
      setLoyalty(null);
      return undefined;
    }
    let active = true;
    let handle;
    try { handle = actorRuntimeController.capture(); } catch { return undefined; }
    salesCloudRepository.getLoyaltyCustomerSummary({
      licenseKey: getLicenseKeyFromDetails(licenseDetails),
      customerId: customer.id,
      actorHandle: handle
    }).then((summary) => {
      handle.assertCurrent();
      if (active && summary?.success === true && (summary.available || Number(summary.spendable_balance || 0) > 0 || (summary.entries || []).length > 0)) {
        setLoyalty(summary);
      } else if (active) setLoyalty(null);
    }).catch(() => {
      try { handle.assertCurrent(); } catch { return; }
      if (active) setLoyalty(null);
    });
    return () => { active = false; };
  }, [show, customer?.id, actor.status, context, canRead, licenseDetails]);

  useEffect(() => {
    if (!show || !customer?.id || actor.status !== 'granted' || !canRead) return undefined;
    let active = true;
    let handle;
    try { handle = actorRuntimeController.capture(); } catch { setHistory((s) => ({ ...s, error: 'Sesión no disponible. Vuelve a iniciar sesión.' })); return undefined; }
    requestLock.current = true;
    setHistory((s) => ({ ...s, loading: true, error: null }));
    reportsRepository.getSalesFinalHistory({ customerId: customer.id, scope, dateFrom: request.from, dateTo: request.to, limit: PAGE_SIZE, offset: request.offset }, { strictOfficial: true, cacheContextKey: context, discardCachedResponse: Boolean(request.discardCachedResponse) })
      .then((result) => {
        handle.assertCurrent();
        if (!active) return;
        const page = validatePage(result, request, customer.id, scope, verifiedPage.current);
        verifiedPage.current = page;
        setHistory((s) => {
          const periodKey = `${request.from}/${request.to}`;
          const rows = request.restart ? s.rows.filter((row) => row.historyPeriodKey !== periodKey) : [...s.rows];
          for (const source of result.rows) {
            const row = { ...source, historyPeriodKey: periodKey };
            const index = rows.findIndex((existing) => matching(existing, row));
            if (index === -1) rows.push(row); else rows[index] = row;
          }
          return { rows, loading: false, error: null, queried: true, hasMore: page.more, uncertain: false, invalidResponse: false, periodChanged: false, effectiveScope: page.scope, range: { from: request.from, to: request.to }, pageLength: result.rows.length };
        });
      }).catch((error) => { if (active) { try { handle.assertCurrent(); setHistory((s) => ({ ...s, loading: false, error: errorText(error), uncertain: true, invalidResponse: ['REPORT_INVALID_PAGE', 'REPORT_RPC_EXPLICITLY_FAILED', 'REPORT_PERIOD_CHANGED'].includes(error?.message), periodChanged: error?.message === 'REPORT_PERIOD_CHANGED' })); } catch { /* stale actor */ } } })
      .finally(() => { if (active) requestLock.current = false; });
    return () => { active = false; requestLock.current = false; };
  }, [show, customer?.id, actor.status, canRead, scope, context, request]);

  const summary = financial.summary;
  const creditSummaryAuthoritative = summary?.success === true && summary?.readOnly !== true
    && summary?.sale_allocation_version === 1 && summary?.sale_balances_authoritative === true
    && Array.isArray(summary?.credit_sales);
  const creditRows = useMemo(() => creditSummaryAuthoritative ? summary.credit_sales : [], [creditSummaryAuthoritative, summary]);
  const sales = useMemo(() => history.rows.map((sale) => {
    const credit = creditRows.find((row) => matching(row, sale));
    const currentBalance = normalizeMoney(credit?.current_balance_due);
    const reconciled = isCreditBalanceReconciled(summary, credit);
    return {
      ...sale,
      abono: credit?.amount_paid,
      originalBalanceDue: credit?.original_balance_due,
      assignedPaymentsTotal: credit?.assigned_payments_total,
      saldoPendiente: reconciled ? currentBalance.amount.toString() : null,
      creditAllocationStatus: credit?.credit_allocation_status,
      creditBalanceReconciled: reconciled
    };
  }), [history.rows, creditRows, summary]);
  const validSales = sales.filter((sale) => !cancelled(sale));
  const allAmountsKnown = validSales.every((sale) => normalizeMoney(sale.total).ok);
  const total = allAmountsKnown ? validSales.reduce((sum, sale) => sum.plus(normalizeMoney(sale.total).amount), normalizeMoney(0).amount) : null;
  const shown = sales.filter((sale) => filter === 'all' || (!cancelled(sale) && (filter === 'fiado' ? isCreditPaymentMethod(sale.paymentMethod) : !isCreditPaymentMethod(sale.paymentMethod) && String(sale.paymentStatus || '').toLowerCase() === 'paid')));
  const ledger = summary?.ledger_entries || summary?.ledgerEntries || [];
  const knownSales = [...creditRows, ...history.rows];
  const ledgerAllocations = (entry) => {
    const allocations = entry.allocation_payload || entry.allocationPayload;
    if (Array.isArray(allocations) && allocations.length > 0) {
      return allocations.map((allocation) => ({
        sale: knownSaleForId(knownSales, allocation.sale_id || allocation.saleId),
        amount: allocation.amount_applied ?? allocation.amountApplied
      }));
    }
    const saleId = entry.sale_id || entry.saleId;
    if (!saleId) return [];
    return [{ sale: knownSaleForId(knownSales, saleId), amount: null }];
  };
  const loadNext = (older = false) => {
    if (requestLock.current || history.loading) return;
    setRequest((r) => older
      ? { from: new Date(new Date(r.from).getTime() - 365 * DAY).toISOString(), to: r.from, offset: 0, discardCachedResponse: false, sequence: r.sequence + 1 }
      : { ...r, offset: r.offset + (history.pageLength || 0), restart: false, discardCachedResponse: Boolean(r.refreshPeriod), sequence: r.sequence + 1 });
  };
  const retry = () => { if (!requestLock.current) setRequest((r) => ({ ...r, offset: history.periodChanged ? 0 : r.offset, restart: Boolean(history.periodChanged || r.restart), refreshPeriod: Boolean(history.periodChanged || r.refreshPeriod), discardCachedResponse: Boolean(history.invalidResponse), sequence: r.sequence + 1 })); };
  if (!show || !customer) return null;
  return <div className="ui-modal purchase-history-modal-overlay" onClick={onClose}>
    <div className="ui-modal__content history-modal-content purchase-history-modal" onClick={(e) => e.stopPropagation()}>
      <div className="purchase-history-modal-header"><div><h2 id={titleId} className="purchase-history-modal-title">Historial del Cliente</h2><p className="purchase-history-modal-subtitle">{customer.name}</p></div><button className="purchase-history-close-button" onClick={onClose} aria-label="Cerrar">&times;</button></div>
      <div className="stats-grid">
        <div className="stat-card"><span className="stat-label">Compras válidas cargadas</span><span className="stat-value">{history.queried && total ? money(total.toString()) : '—'}</span></div>
        <div className="stat-card"><span className="stat-label">Ticket promedio cargado</span><span className="stat-value">{history.queried && total && validSales.length ? money(total.div(validSales.length).toString()) : '—'}</span></div>
        <div className="stat-card"><span className="stat-label">Deuda Actual</span><span className="stat-value">{money(summary?.readOnly === true ? null : summary?.customer?.debt)}</span></div>
      </div>
      <div className="history-toolbar" role="status">
        {actor.status !== 'granted' ? 'Sesión no disponible. Vuelve a iniciar sesión.' : !canRead ? 'Sin permiso de reportes: solo se muestra información crediticia autorizada.' : (history.effectiveScope || scope) !== 'license' ? 'Alcance comercial: tus ventas.' : 'Alcance comercial: licencia autorizada.'}
        {canRead && history.range && <p>{history.hasMore || history.uncertain ? 'Período parcialmente cargado' : 'Período consultado completo'}: {new Date(history.range.from).toLocaleDateString('es-MX')} – {new Date(history.range.to).toLocaleDateString('es-MX')}. Hay períodos anteriores sin consultar. Los importes corresponden solo a las ventas cargadas.</p>}
        {history.error && <p role="alert">{history.periodChanged ? 'El período cambió durante la consulta. Reinícialo para obtener una cobertura coherente.' : history.error} <button onClick={retry}>{history.periodChanged ? 'Reiniciar período' : 'Reintentar'}</button></p>}
      </div>
      {canRead && <div className="history-toolbar"><div className="filter-group">{[['all', 'Todos'], ['fiado', 'Fiados'], ['paid', 'Pagados']].map(([value, label]) => <button key={value} className={`filter-chip ${filter === value ? 'active' : ''}`} aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>)}</div></div>}
      <div className="history-toolbar history-ledger-toolbar"><div className="history-ledger-content"><strong className="history-ledger-title">{summary?.readOnly === true ? 'Crédito local sin conexión' : 'Crédito cloud'}</strong>
        {actor.status !== 'granted' ? <p>Crédito no disponible sin una sesión activa.</p> : financial.loading ? <p>Cargando crédito…</p> : financial.error ? <p role="alert">No se pudo consultar el crédito. <button onClick={() => setFinancialRetry((n) => n + 1)}>Reintentar</button></p> : <>
          {summary?.readOnly === true ? <p>Datos locales disponibles en este dispositivo; pueden estar desactualizados y su cobertura es limitada.</p> : summary?.ledger_reconciliation_complete !== true && <p>Movimientos disponibles; el ledger histórico no está completo.</p>}
          {ledger.length > 0 ? <div className="history-ledger-list" role="region" aria-label="Movimientos del ledger de crédito" tabIndex={0}>{ledger.map((entry) => {
            const createdAt = entry.created_at || entry.createdAt || entry.timestamp;
            const actorName = entry.actor_name || entry.actorName;
            const allocations = ledgerAllocations(entry);
            return <div key={entry.id} className="history-item-header history-ledger-row"><div className="info-col"><div className="info-top"><span className="sale-id">#{String(entry.id).slice(-6)}</span><span className="badge badge-fiado">{ledgerTypeLabel(entry.type)}</span></div><div className="info-sub">{createdAt ? new Date(createdAt).toLocaleString('es-MX') : 'Fecha no disponible'}{actorName ? ` - ${actorName}` : ''}</div>{allocations.length > 0 && <div className="info-sub history-ledger-allocations">{allocations.map((allocation, index) => <span key={`${entry.id}-allocation-${index}`}>Asociado a {allocation.sale ? getSaleDisplayReference(allocation.sale) : 'folio de venta no disponible'}{allocation.amount !== null && allocation.amount !== undefined ? ` · ${money(allocation.amount)}` : ''}{index < allocations.length - 1 ? ' · ' : ''}</span>)}</div>}</div><div className="amount-col">{money(entry.amount)}</div></div>;
          })}</div> : <p>No hay movimientos disponibles en este resumen.</p>}
        {creditRows.filter((row) => !sales.some((sale) => matching(row, sale))).map((row) => <div key={row.id} className="history-ledger-row"><span>Nota financiera (fuera de las ventas cargadas) {getSaleDisplayReference(row)} · </span><span>Fiado original: {money(row.original_balance_due)} · Abonos asignados: {money(row.assigned_payments_total)} · Saldo vigente: {isCreditBalanceReconciled(summary, row) ? money(row.current_balance_due) : 'Sin conciliar por nota'}</span></div>)}
        </>}
      </div></div>
      {canRead && loyalty && <div className="history-toolbar history-ledger-toolbar">
        <div className="history-ledger-content">
          <strong className="history-ledger-title">Monedero de farmacia</strong>
          <p>Saldo disponible: {money(loyalty.spendable_balance)} · Déficit: {money(loyalty.deficit_balance)}</p>
          {loyalty.next_expiry_at && <p>Próximo vencimiento: {new Date(loyalty.next_expiry_at).toLocaleDateString('es-MX')}</p>}
          {loyalty.entries?.length > 0 ? <div className="history-ledger-list" role="region" aria-label="Movimientos del monedero" tabIndex={0}>
            {loyalty.entries.map((entry, index) => <div className="history-item-header history-ledger-row" key={`${entry.reference_entry_id || entry.source_sale_id || entry.event_type}-${index}`}>
              <div className="info-col"><div className="info-top"><span className="badge badge-fiado">{loyaltyTypeLabel(entry.event_type)}</span></div>
                <div className="info-sub">{entry.created_at ? new Date(entry.created_at).toLocaleString('es-MX') : 'Fecha no disponible'}{entry.expires_at ? ` · Vence ${new Date(entry.expires_at).toLocaleDateString('es-MX')}` : ''}</div>
              </div><div className="amount-col">{money(entry.amount)}</div>
            </div>)}
          </div> : <p>Sin movimientos de monedero.</p>}
        </div>
      </div>}
      {canRead && <div className="history-list-container">
        {history.loading && <div className="loading-state">Cargando transacciones…</div>}
        {!history.loading && !history.error && history.queried && shown.length === 0 && <div className="empty-state"><p>{history.hasMore || history.uncertain ? 'Sin resultados en la parte cargada del período.' : 'Sin transacciones confirmadas para este filtro en el período consultado.'}</p></div>}
        {shown.map((sale, index) => {
          const isCredit = isCreditPaymentMethod(sale.paymentMethod);
          const isCancelled = cancelled(sale);
          const paymentStatus = String(sale.paymentStatus || '').toLowerCase();
          const currentBalance = normalizeMoney(sale.saldoPendiente);
          const hasCurrentBalance = isCredit && sale.creditBalanceReconciled && currentBalance.ok;
          const initialPaid = hasPositiveAmount(sale.abono);
          const laterPayments = hasPositiveAmount(sale.assignedPaymentsTotal);
          const paymentLabel = isCredit
            ? !hasCurrentBalance ? 'Sin conciliar por nota'
              : currentBalance.amount.eq(0) ? 'Liquidada'
                : laterPayments || initialPaid ? 'Pago parcial' : 'Pago pendiente'
            : paymentStatus === 'paid' ? 'Liquidada' : ['partial', 'partially_paid'].includes(paymentStatus) ? 'Pago parcial' : paymentStatus ? 'Pago pendiente' : 'Estado de pago no disponible';
          return <div key={sale.id} className={`history-item ${isCredit ? 'type-fiado' : 'type-sale'} ${expanded === sale.id ? 'expanded' : ''}`}>
            <button type="button" className="history-item-header history-item-toggle" aria-expanded={expanded === sale.id} aria-controls={expanded === sale.id ? `${titleId}-sale-${index}` : undefined} onClick={() => setExpanded(expanded === sale.id ? null : sale.id)}><span className="info-col"><span className="info-top"><span className="sale-id">{getSaleDisplayReference(sale) || 'Referencia no disponible'}</span><span className={`badge ${isCredit || isCancelled || paymentStatus !== 'paid' ? 'badge-fiado' : 'badge-paid'}`}>{isCancelled ? 'CANCELADA' : isCredit ? 'CRÉDITO' : sale.paymentStatus === 'paid' ? 'PAGADO' : (sale.paymentStatus || 'VENTA')}</span></span><span className="info-sub">{sale.timestamp ? new Date(sale.timestamp).toLocaleString('es-MX') : 'Fecha no disponible'}{!isCancelled ? ` · ${paymentLabel}` : ''}</span></span><span className="amount-col"><span className="amount">{isCredit ? hasCurrentBalance ? money(currentBalance.amount.toString()) : 'Sin conciliar por nota' : money(sale.total)}<small>{isCredit ? 'Saldo vigente' : 'Total'}</small></span></span></button>
            {expanded === sale.id && <div id={`${titleId}-sale-${index}`} className="history-item-details"><ul className="item-list">{(sale.items || []).length === 0 && <li>Detalle de productos no disponible.</li>}{(sale.items || []).map((item, index) => <li key={`${item.id || 'item'}-${index}`} className="detail-row"><span>{item.quantity}x {item.name}</span><span>{money(lineAmount(item))}</span></li>)}</ul>
              {isCredit && <div className="fiado-breakdown"><div className="breakdown-row"><span>Total original:</span><span>{money(sale.total)}</span></div><div className="breakdown-row"><span>Abono inicial:</span><span>{money(sale.abono)}</span></div><div className="breakdown-row"><span>Fiado original:</span><span>{money(sale.originalBalanceDue)}</span></div><div className="breakdown-row"><span>Abonos posteriores asignados:</span><span>{money(sale.assignedPaymentsTotal)}</span></div><div className="breakdown-row total-debt"><span>Saldo vigente:</span><span>{hasCurrentBalance ? money(currentBalance.amount.toString()) : 'Sin conciliar por nota'}</span></div><div className="breakdown-row"><span>Estado:</span><span>{paymentLabel}</span></div></div>}
              <small className="transaction-hash">ID: {sale.id}{sale.folio && sale.folio !== getSaleDisplayReference(sale) ? ` · Folio financiero: ${sale.folio}` : ''}</small></div>}
          </div>;
        })}
        {history.queried && !history.error && <div className="history-toolbar">{history.uncertain ? <button disabled={history.loading} onClick={retry}>Reintentar consulta incompleta</button> : history.hasMore ? <button disabled={history.loading} onClick={() => loadNext(false)}>Cargar más del período</button> : <button disabled={history.loading} onClick={() => loadNext(true)}>Consultar período anterior</button>}</div>}
      </div>}
    </div>
  </div>;
}
