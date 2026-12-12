import { useEffect, useMemo, useRef, useState } from 'react';
import { useAppStore } from '../../store/useAppStore';
import { actorRuntimeController } from '../../services/auth/actorRuntimeController';
import { useActorRuntimeSnapshot } from '../../services/auth/useActorRuntimeSnapshot';
import { canReadSalesReports, getSalesFinalHistoryScope } from '../../services/auth/salesPermissionPolicy';
import { customerCreditRepository } from '../../services/customerCredit/customerCreditRepository';
import { reportsRepository } from '../../services/reports/reportsRepository';
import { getSaleDisplayReference, getSaleIdentityReferences } from '../../services/sales/saleReference';
import { formatMoneyValue, isCreditPaymentMethod, normalizeMoney } from '../../services/customerMessaging';

const DAY = 86400000;
const PAGE_SIZE = 500;
const cancelled = (sale) => ['cancelled', 'canceled', 'reversed'].includes(String(sale.status || '').toLowerCase()) || Boolean(sale.cancelledAt || sale.cancelled_at || sale.cancellationId || sale.cancellation_id);
const matching = (a, b) => {
  const refs = new Set(getSaleIdentityReferences(a));
  return getSaleIdentityReferences(b).some((ref) => refs.has(ref));
};
const money = (value) => formatMoneyValue(value);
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

function CloudHistory({ show, onClose, customer, actor, context }) {
  const [financial, setFinancial] = useState({ loading: true, summary: null, error: false });
  const [financialRetry, setFinancialRetry] = useState(0);
  const [history, setHistory] = useState({ rows: [], loading: false, error: null, queried: false, hasMore: false, uncertain: false, range: null });
  const [filter, setFilter] = useState('all');
  const [expanded, setExpanded] = useState(null);
  const [request, setRequest] = useState(() => {
    const end = new Date();
    return { from: new Date(end.getTime() - 365 * DAY).toISOString(), to: end.toISOString(), offset: 0, sequence: 0 };
  });
  const requestLock = useRef(false);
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
    if (!show || !customer?.id || actor.status !== 'granted' || !canRead) return undefined;
    let active = true;
    let handle;
    try { handle = actorRuntimeController.capture(); } catch { setHistory((s) => ({ ...s, error: 'Sesión no disponible. Vuelve a iniciar sesión.' })); return undefined; }
    requestLock.current = true;
    setHistory((s) => ({ ...s, loading: true, error: null }));
    reportsRepository.getSalesFinalHistory({ customerId: customer.id, scope, dateFrom: request.from, dateTo: request.to, limit: PAGE_SIZE, offset: request.offset }, { strictOfficial: true, cacheContextKey: context })
      .then((result) => {
        handle.assertCurrent();
        if (!active) return;
        if (result?.success !== true || !Array.isArray(result.rows)) throw new Error('REPORT_RPC_EXPLICITLY_FAILED');
        const raw = result.raw || result;
        const effectiveScope = raw.scope;
        if (!['mine', 'self', 'license'].includes(effectiveScope) || (scope === 'mine' && effectiveScope === 'license')) throw new Error('REPORT_SCOPE_UNVERIFIED');
        const count = raw.total_count ?? raw.totalCount;
        const actualRange = raw.date_range || raw.dateRange;
        const rangeMatches = actualRange && new Date(actualRange.date_from).getTime() === new Date(request.from).getTime() && new Date(actualRange.date_to).getTime() === new Date(request.to).getTime();
        const offsetMatches = raw.offset !== undefined && Number(raw.offset) === request.offset;
        const hasMetadata = Boolean(rangeMatches && offsetMatches) && (raw.has_more !== undefined || raw.hasMore !== undefined || (count !== null && count !== undefined && Number.isFinite(Number(count))));
        const more = raw.has_more !== undefined ? Boolean(raw.has_more) : raw.hasMore !== undefined ? Boolean(raw.hasMore) : Number(count) > request.offset + result.rows.length;
        if (more && result.rows.length === 0) throw new Error('REPORT_INCOMPLETE_PAGE');
        setHistory((s) => {
          const rows = [...s.rows];
          for (const row of result.rows) {
            const index = rows.findIndex((existing) => matching(existing, row));
            if (index === -1) rows.push(row); else rows[index] = row;
          }
          return { rows, loading: false, error: null, queried: true, hasMore: more, uncertain: !hasMetadata, effectiveScope, range: { from: request.from, to: request.to }, pageLength: result.rows.length };
        });
      }).catch((error) => { if (active) { try { handle.assertCurrent(); setHistory((s) => ({ ...s, loading: false, error: errorText(error) })); } catch { /* stale actor */ } } })
      .finally(() => { if (active) requestLock.current = false; });
    return () => { active = false; requestLock.current = false; };
  }, [show, customer?.id, actor.status, canRead, scope, context, request]);

  const summary = financial.summary;
  const creditRows = useMemo(() => summary?.sale_balances_authoritative === true && Array.isArray(summary.credit_sales) ? summary.credit_sales : [], [summary]);
  const sales = useMemo(() => history.rows.map((sale) => {
    const credit = creditRows.find((row) => matching(row, sale));
    return { ...sale, abono: credit?.amount_paid, originalBalanceDue: credit?.original_balance_due,
      assignedPaymentsTotal: credit?.assigned_payments_total, saldoPendiente: credit?.current_balance_due,
      creditAllocationStatus: credit?.credit_allocation_status };
  }), [history.rows, creditRows]);
  const validSales = sales.filter((sale) => !cancelled(sale));
  const allAmountsKnown = validSales.every((sale) => normalizeMoney(sale.total).ok);
  const total = allAmountsKnown ? validSales.reduce((sum, sale) => sum.plus(normalizeMoney(sale.total).amount), normalizeMoney(0).amount) : null;
  const shown = sales.filter((sale) => filter === 'all' || (!cancelled(sale) && (filter === 'fiado' ? isCreditPaymentMethod(sale.paymentMethod) : !isCreditPaymentMethod(sale.paymentMethod) && String(sale.paymentStatus || '').toLowerCase() === 'paid')));
  const ledger = summary?.ledger_entries || summary?.ledgerEntries || [];
  const loadNext = (older = false) => {
    if (requestLock.current || history.loading) return;
    setRequest((r) => older
      ? { from: new Date(new Date(r.from).getTime() - 365 * DAY).toISOString(), to: r.from, offset: 0, sequence: r.sequence + 1 }
      : { ...r, offset: r.offset + (history.pageLength || 0), sequence: r.sequence + 1 });
  };
  const retry = () => { if (!requestLock.current) setRequest((r) => ({ ...r, sequence: r.sequence + 1 })); };
  if (!show || !customer) return null;
  return <div className="ui-modal purchase-history-modal-overlay" onClick={onClose}>
    <div className="ui-modal__content history-modal-content purchase-history-modal" onClick={(e) => e.stopPropagation()}>
      <div className="purchase-history-modal-header"><div><h2 className="purchase-history-modal-title">Historial del Cliente</h2><p className="purchase-history-modal-subtitle">{customer.name}</p></div><button className="purchase-history-close-button" onClick={onClose} aria-label="Cerrar">&times;</button></div>
      <div className="stats-grid">
        <div className="stat-card"><span className="stat-label">Compras válidas cargadas</span><span className="stat-value">{history.queried && total ? money(total.toString()) : '—'}</span></div>
        <div className="stat-card"><span className="stat-label">Ticket promedio cargado</span><span className="stat-value">{history.queried && total && validSales.length ? money(total.div(validSales.length).toString()) : '—'}</span></div>
        <div className="stat-card"><span className="stat-label">Deuda Actual</span><span className="stat-value">{money(summary?.customer?.debt)}</span></div>
      </div>
      <div className="history-toolbar" role="status">
        {actor.status !== 'granted' ? 'Sesión no disponible. Vuelve a iniciar sesión.' : !canRead ? 'Sin permiso de reportes: solo se muestra información crediticia autorizada.' : (history.effectiveScope || scope) !== 'license' ? 'Alcance comercial: tus ventas.' : 'Alcance comercial: licencia autorizada.'}
        {canRead && history.range && <p>{history.hasMore || history.uncertain ? 'Período parcialmente cargado' : 'Período consultado completo'}: {new Date(history.range.from).toLocaleDateString('es-MX')} – {new Date(history.range.to).toLocaleDateString('es-MX')}. Hay períodos anteriores sin consultar. Los importes corresponden solo a las ventas cargadas.</p>}
        {history.error && <p role="alert">{history.error} <button onClick={retry}>Reintentar</button></p>}
      </div>
      {canRead && <div className="history-toolbar"><div className="filter-group">{[['all', 'Todos'], ['fiado', 'Fiados'], ['paid', 'Pagados']].map(([value, label]) => <button key={value} className={`filter-chip ${filter === value ? 'active' : ''}`} onClick={() => setFilter(value)}>{label}</button>)}</div></div>}
      <div className="history-toolbar history-ledger-toolbar"><div className="history-ledger-content"><strong className="history-ledger-title">Crédito cloud</strong>
        {actor.status !== 'granted' ? <p>Crédito no disponible sin una sesión activa.</p> : financial.loading ? <p>Cargando crédito…</p> : financial.error ? <p role="alert">No se pudo consultar el crédito. <button onClick={() => setFinancialRetry((n) => n + 1)}>Reintentar</button></p> : <>
          {summary?.ledger_reconciliation_complete !== true && <p>Movimientos disponibles; el ledger histórico no está completo.</p>}
          {ledger.length > 0 ? <div className="history-ledger-list" role="region" aria-label="Movimientos del ledger de crédito" tabIndex={0}>{ledger.map((entry) => {
            const createdAt = entry.created_at || entry.createdAt || entry.timestamp;
            const actorName = entry.actor_name || entry.actorName;
            return <div key={entry.id} className="history-item-header history-ledger-row"><div className="info-col"><div className="info-top"><span className="sale-id">#{String(entry.id).slice(-6)}</span><span className="badge badge-fiado">{entry.type || 'LEDGER'}</span></div><div className="info-sub">{createdAt ? new Date(createdAt).toLocaleString('es-MX') : 'Fecha no disponible'}{actorName ? ` - ${actorName}` : ''}</div></div><div className="amount-col">{money(entry.amount)}</div></div>;
          })}</div> : <p>No hay movimientos disponibles en este resumen.</p>}
          {creditRows.filter((row) => !sales.some((sale) => matching(row, sale))).map((row) => <div key={row.id} className="history-ledger-row"><span>Nota financiera (fuera de las ventas cargadas) {getSaleDisplayReference(row)} · </span><span>Fiado original: {money(row.original_balance_due)} · Abonos asignados: {money(row.assigned_payments_total)} · Saldo vigente: {row.current_balance_due === null || row.current_balance_due === undefined ? 'Sin conciliar por nota' : money(row.current_balance_due)}</span></div>)}
        </>}
      </div></div>
      {canRead && <div className="history-list-container">
        {history.loading && <div className="loading-state">Cargando transacciones…</div>}
        {!history.loading && !history.error && history.queried && shown.length === 0 && <div className="empty-state"><p>{history.hasMore || history.uncertain ? 'Sin resultados en la parte cargada del período.' : 'Sin transacciones confirmadas para este filtro en el período consultado.'}</p></div>}
        {shown.map((sale) => {
          const isCredit = isCreditPaymentMethod(sale.paymentMethod);
          const isCancelled = cancelled(sale);
          const paymentStatus = String(sale.paymentStatus || '').toLowerCase();
          const paymentLabel = paymentStatus === 'paid' ? 'Liquidada' : ['partial', 'partially_paid'].includes(paymentStatus) ? 'Pago parcial' : paymentStatus ? 'Pago pendiente' : 'Estado de pago no disponible';
          return <div key={sale.id} className={`history-item ${isCredit ? 'type-fiado' : 'type-sale'} ${expanded === sale.id ? 'expanded' : ''}`}>
            <div className="history-item-header" onClick={() => setExpanded(expanded === sale.id ? null : sale.id)}><div className="info-col"><div className="info-top"><span className="sale-id">{getSaleDisplayReference(sale) || 'Referencia no disponible'}</span><span className={`badge ${isCredit || isCancelled || paymentStatus !== 'paid' ? 'badge-fiado' : 'badge-paid'}`}>{isCancelled ? 'CANCELADA' : isCredit ? 'CRÉDITO' : sale.paymentStatus === 'paid' ? 'PAGADO' : (sale.paymentStatus || 'VENTA')}</span></div><div className="info-sub">{sale.timestamp ? new Date(sale.timestamp).toLocaleString('es-MX') : 'Fecha no disponible'}{!isCancelled ? ` · ${paymentLabel}` : ''}</div></div><div className="amount-col"><span className="amount">{money(sale.total)}</span></div></div>
            {expanded === sale.id && <div className="history-item-details"><ul className="item-list">{(sale.items || []).length === 0 && <li>Detalle de productos no disponible.</li>}{(sale.items || []).map((item, index) => <li key={`${item.id || 'item'}-${index}`} className="detail-row"><span>{item.quantity}x {item.name}</span><span>{money(lineAmount(item))}</span></li>)}</ul>
              {isCredit && <div className="fiado-breakdown"><div className="breakdown-row"><span>Abono inicial:</span><span>{money(sale.abono)}</span></div><div className="breakdown-row"><span>Fiado original:</span><span>{money(sale.originalBalanceDue)}</span></div><div className="breakdown-row"><span>Abonos asignados:</span><span>{money(sale.assignedPaymentsTotal)}</span></div><div className="breakdown-row total-debt"><span>Saldo vigente:</span><span>{sale.saldoPendiente === null || sale.saldoPendiente === undefined ? 'Sin conciliar por nota' : money(sale.saldoPendiente)}</span></div></div>}
              <small className="transaction-hash">ID: {sale.id}{sale.folio && sale.folio !== getSaleDisplayReference(sale) ? ` · Folio financiero: ${sale.folio}` : ''}</small></div>}
          </div>;
        })}
        {history.queried && !history.error && <div className="history-toolbar">{history.uncertain ? <button disabled={history.loading} onClick={retry}>Reintentar consulta incompleta</button> : history.hasMore ? <button disabled={history.loading} onClick={() => loadNext(false)}>Cargar más del período</button> : <button disabled={history.loading} onClick={() => loadNext(true)}>Consultar período anterior</button>}</div>}
      </div>}
    </div>
  </div>;
}
