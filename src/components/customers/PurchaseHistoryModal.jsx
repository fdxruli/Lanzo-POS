import { useState, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { queryByIndex, STORES } from '../../services/database';
import './PurchaseHistoryModal.css';
import CloudPurchaseHistory from './CloudPurchaseHistory';
import Logger from '../../services/Logger';
import { getSafeCustomerDebt, formatCustomerDebt } from '../../utils/customerUtils';
import { customerCreditRepository } from '../../services/customerCredit/customerCreditRepository';
import { actorRuntimeController } from '../../services/auth/actorRuntimeController';
import { useActorRuntimeSnapshot } from '../../services/auth/useActorRuntimeSnapshot';
import { useAppStore } from '../../store/useAppStore';
import {
  formatMoneyValue,
  isCreditPaymentMethod,
  normalizeMoney
} from '../../services/customerMessaging';

// Iconos simples (puedes reemplazarlos por lucide-react o fontawesome si usas)
const ChevronIcon = ({ expanded }) => (
  <span className={`history-chevron ${expanded ? 'history-chevron--expanded' : ''}`}>
    ▼
  </span>
);

const EMPTY_HISTORY_ROWS = [];

export default function PurchaseHistoryModal(props) {
  return props.isCloudCredit ? <CloudPurchaseHistory {...props} /> : <LocalPurchaseHistory {...props} />;
}

function LocalPurchaseHistory({ show, onClose, customer, isCloudCredit = false }) {
  const actorRuntime = useActorRuntimeSnapshot();
  const licenseDetails = useAppStore((state) => state.licenseDetails);
  const companyProfile = useAppStore((state) => state.companyProfile);
  const licenseIdentity = licenseDetails?.license_id
    || licenseDetails?.licenseId
    || licenseDetails?.license_key
    || licenseDetails?.licenseKey
    || null;
  const businessIdentity = companyProfile?.id || companyProfile?.business_id || null;
  const historyScope = JSON.stringify([
    Boolean(show), customer?.id || null, Boolean(isCloudCredit),
    actorRuntime.status || 'locked', actorRuntime.actorKey || null,
    actorRuntime.generation ?? null, actorRuntime.tenant?.opaqueId || null,
    actorRuntime.tenant?.databaseName || null, licenseIdentity, businessIdentity
  ]);
  const historyScopeRef = useRef(historyScope);
  const historyRequestRef = useRef(0);
  const [historyState, setHistoryState] = useState({
    scope: null, sales: [], ledgerEntries: [], currentDebt: null, loading: false
  });

  // Novedades: Filtros y Acordeón
  const [filterType, setFilterType] = useState('all'); // 'all', 'fiado', 'paid'
  const [expandedSaleId, setExpandedSaleId] = useState(null);

  useLayoutEffect(() => {
    historyScopeRef.current = historyScope;
  }, [historyScope]);

  useEffect(() => {
    const requestId = ++historyRequestRef.current;
    const customerId = customer?.id || null;
    const scope = historyScope;
    if (!show || !customerId || actorRuntime.status !== 'granted') {
      setHistoryState({ scope, sales: [], ledgerEntries: [], currentDebt: null, loading: false });
      return () => {
        if (historyRequestRef.current === requestId) historyRequestRef.current += 1;
      };
    }

    let actorHandle;
    try {
      actorHandle = actorRuntimeController.capture();
    } catch {
      setHistoryState({ scope, sales: [], ledgerEntries: [], currentDebt: null, loading: false });
      return () => {
        if (historyRequestRef.current === requestId) historyRequestRef.current += 1;
      };
    }

    setHistoryState({ scope, sales: [], ledgerEntries: [], currentDebt: null, loading: true });
    const isCurrentRequest = () => (
      historyRequestRef.current === requestId && historyScopeRef.current === scope
    );
    void (async () => {
      try {
        const customerSales = await queryByIndex(STORES.SALES, 'customerId', customerId);
        actorHandle.assertCurrent();
        if (!isCurrentRequest()) return;
        const sortedSales = customerSales.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
        const summary = await customerCreditRepository.getCustomerCreditSummary(customerId);
        actorHandle.assertCurrent();
        if (!isCurrentRequest()) return;

        let nextSales = sortedSales;
        if (isCloudCredit && summary?.sale_balances_authoritative === true) {
          const localById = new Map(sortedSales.map(sale => [sale.id, sale]));
          const cloudRows = (summary.credit_sales || []).map(cloud => {
            const id = cloud.local_sale_id || cloud.id;
            const local = localById.get(id) || {};
            localById.delete(id);
            return { ...local, id, total: cloud.total, abono: cloud.amount_paid,
              paymentMethod: cloud.payment_method, timestamp: cloud.sold_at,
              status: cloud.status, items: local.items || [],
              originalBalanceDue: cloud.original_balance_due,
              assignedPaymentsTotal: cloud.assigned_payments_total,
              saldoPendiente: cloud.current_balance_due,
              creditAllocationStatus: cloud.credit_allocation_status };
          });
          nextSales = [...cloudRows, ...Array.from(localById.values(), sale => ({ ...sale, saldoPendiente: null }))]
            .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
        } else if (isCloudCredit) {
          nextSales = sortedSales.map(sale => ({ ...sale, saldoPendiente: null }));
        }
        const entries = summary?.ledger_entries || summary?.ledgerEntries || [];
        setHistoryState({
          scope,
          sales: nextSales,
          ledgerEntries: Array.isArray(entries) ? entries : [],
          currentDebt: summary?.success === true && summary?.customer?.debt !== undefined
            ? summary.customer.debt : null,
          loading: false
        });
      } catch (error) {
        if (!isCurrentRequest()) return;
        try { actorHandle.assertCurrent(); } catch { return; }
        Logger.error('Error cargando historial:', error);
        setHistoryState({ scope, sales: [], ledgerEntries: [], currentDebt: null, loading: false });
      }
    })();

    // Reiniciar estados al abrir
    return () => {
      if (historyRequestRef.current === requestId) historyRequestRef.current += 1;
      setExpandedSaleId(null);
      setFilterType('all');
    };
  }, [show, customer?.id, isCloudCredit, historyScope, actorRuntime.status]);

  const historyMatchesCurrentScope = historyState.scope === historyScope;
  const sales = historyMatchesCurrentScope ? historyState.sales : EMPTY_HISTORY_ROWS;
  const ledgerEntries = historyMatchesCurrentScope ? historyState.ledgerEntries : EMPTY_HISTORY_ROWS;
  const currentDebt = historyMatchesCurrentScope ? historyState.currentDebt : null;
  const loading = Boolean(show && customer?.id && actorRuntime.status === 'granted'
    && (!historyMatchesCurrentScope || historyState.loading));

  const toggleDetails = (saleId) => {
    setExpandedSaleId(prev => prev === saleId ? null : saleId);
  };

  // Filtrado en memoria
  const filteredSales = useMemo(() => {
    return sales.filter(sale => {
      if (filterType === 'fiado') return isCreditPaymentMethod(sale.paymentMethod ?? sale.payment_method);
      if (filterType === 'paid') return !isCreditPaymentMethod(sale.paymentMethod ?? sale.payment_method);
      return true;
    });
  }, [sales, filterType]);

  // Cálculos estadísticos
  const stats = useMemo(() => {
    const totalPurchases = sales.length;
    const totalAmount = sales.reduce((sum, sale) => sum + Number(sale.total || 0), 0);
    const averageTicket = totalPurchases > 0 ? totalAmount / totalPurchases : 0;
    return { totalPurchases, totalAmount, averageTicket };
  }, [sales]);

  if (!show || !customer) return null;

  return (
    <div className="ui-modal purchase-history-modal-overlay" onClick={onClose}>
      <div className="ui-modal__content history-modal-content purchase-history-modal"
        onClick={(e) => e.stopPropagation()}
      >

        {/* HEADER */}
        <div className="purchase-history-modal-header">
          <div>
            <h2 className="purchase-history-modal-title">Historial del Cliente</h2>
            <p className="purchase-history-modal-subtitle">{customer.name}</p>
          </div>
          <button className="purchase-history-close-button" onClick={onClose}>&times;</button>
        </div>

        {/* RESUMEN FINANCIERO (TARJETAS) */}
        <div className="stats-grid">
          <div className="stat-card">
            <span className="stat-label">Total Gastado</span>
            <span className="stat-value">${stats.totalAmount.toLocaleString('es-MX', { minimumFractionDigits: 2 })}</span>
          </div>
          <div className="stat-card">
            <span className="stat-label">Ticket Promedio</span>
            <span className="stat-value">${stats.averageTicket.toLocaleString('es-MX', { minimumFractionDigits: 2 })}</span>
          </div>
          <div className={`stat-card ${getSafeCustomerDebt(currentDebt ?? customer.debt) > 0 ? 'debt-warning' : 'debt-clean'}`}>
            <span className="stat-label">Deuda Actual</span>
            <span className="stat-value">${formatCustomerDebt(currentDebt ?? customer.debt)}</span>
          </div>
        </div>

        {/* BARRA DE HERRAMIENTAS / FILTROS */}
        <div className="history-toolbar">
          <div className="filter-group">
            <button
              className={`filter-chip ${filterType === 'all' ? 'active' : ''}`}
              onClick={() => setFilterType('all')}
            >
              Todos ({sales.length})
            </button>
            <button
              className={`filter-chip ${filterType === 'fiado' ? 'active' : ''}`}
              onClick={() => setFilterType('fiado')}
            >
              Fiados
            </button>
            <button
              className={`filter-chip ${filterType === 'paid' ? 'active' : ''}`}
              onClick={() => setFilterType('paid')}
            >
              Pagados
            </button>
          </div>
        </div>

        {(isCloudCredit || ledgerEntries.length > 0) && (
          <div className="history-toolbar history-ledger-toolbar">
            <div className="history-ledger-content">
              <strong className="history-ledger-title">
                Ledger de credito{isCloudCredit ? ' cloud' : ''}
              </strong>
              {ledgerEntries.length === 0 ? (
                <p className="history-ledger-empty">Sin movimientos de ledger registrados.</p>
              ) : (
                <div className="history-ledger-list" role="region" aria-label="Movimientos del ledger de crédito" tabIndex={0}>
                  {ledgerEntries.map((entry) => {
                    const normalizedAmount = normalizeMoney(entry.amount ?? 0);
                    const amountIsNegative = normalizedAmount.ok && normalizedAmount.amount.lt(0);
                    const createdAt = entry.created_at || entry.createdAt || entry.timestamp;
                    return (
                      <div key={entry.id} className="history-item-header history-ledger-row">
                        <div className="info-col">
                          <div className="info-top">
                            <span className="sale-id">#{String(entry.id).slice(-6)}</span>
                            <span className={`badge ${amountIsNegative ? 'badge-paid' : 'badge-fiado'}`}>
                              {entry.type || 'LEDGER'}
                            </span>
                          </div>
                          <div className="info-sub">
                            {createdAt ? new Date(createdAt).toLocaleString('es-MX') : 'Fecha no disponible'}
                            {entry.actor_name || entry.actorName ? ` - ${entry.actor_name || entry.actorName}` : ''}
                          </div>
                        </div>
                        <div className="amount-col">
                          <span className="amount">
                            {amountIsNegative ? '' : '+'}{formatMoneyValue(entry.amount)}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {/* LISTA DE COMPRAS */}
        <div className="history-list-container">
          {loading ? (
            <div className="loading-state">Cargando transacciones...</div>
          ) : filteredSales.length === 0 ? (
            <div className="empty-state">
              <p>No se encontraron movimientos con este filtro.</p>
            </div>
          ) : (
            filteredSales.map(sale => {
              const isFiado = isCreditPaymentMethod(sale.paymentMethod ?? sale.payment_method);
              const isExpanded = expandedSaleId === sale.id;
              const dateObj = new Date(sale.timestamp);

              return (
                <div
                  key={sale.id}
                  className={`history-item ${isFiado ? 'type-fiado' : 'type-sale'} ${isExpanded ? 'expanded' : ''}`}
                  onClick={() => toggleDetails(sale.id)}
                >
                  {/* Cabecera de la Fila (Siempre visible) */}
                  <div className="history-item-header">
                    <div className="date-col">
                      <span className="day">{dateObj.getDate()}</span>
                      <span className="month">{dateObj.toLocaleString('es-MX', { month: 'short' })}</span>
                    </div>

                    <div className="info-col">
                      <div className="info-top">
                        <span className="sale-id">#{sale.id ? sale.id.toString().slice(-4) : '---'}</span>
                        {isFiado ? (
                          <span className="badge badge-fiado">CRÉDITO</span>
                        ) : (
                          <span className="badge badge-paid">PAGADO</span>
                        )}
                      </div>
                      <div className="info-sub">
                        {sale.items.length} productos • {dateObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </div>
                    </div>

                    <div className="amount-col">
                      <span className="amount">{formatMoneyValue(sale.total)}</span>
                      <ChevronIcon expanded={isExpanded} />
                    </div>
                  </div>

                  {/* Detalles Desplegables */}
                  {isExpanded && (
                    <div className="history-item-details" onClick={(e) => e.stopPropagation()}>
                      <div className="details-divider"></div>
                      <ul className="item-list">
                        {sale.items.map((item, idx) => (
                          <li key={`${item.id}-${idx}`} className="detail-row">
                            <span>{item.quantity}x {item.name}</span>
                            <span>{formatMoneyValue(
                              (() => {
                                const price = normalizeMoney(item.price ?? 0);
                                const quantity = normalizeMoney(item.quantity ?? 1);
                                return price.ok && quantity.ok ? price.amount.times(quantity.amount).toString() : null;
                              })()
                            )}</span>
                          </li>
                        ))}
                      </ul>

                      {isFiado && (
                        <div className="fiado-breakdown">
                          <div className="breakdown-row">
                            <span>Abono Inicial:</span>
                            <span>- {formatMoneyValue(sale.abono)}</span>
                          </div>
                          {isCloudCredit && (
                            <>
                              <div className="breakdown-row"><span>Fiado original:</span><span>{formatMoneyValue(sale.originalBalanceDue)}</span></div>
                              <div className="breakdown-row"><span>Abonos asignados:</span><span>{formatMoneyValue(sale.assignedPaymentsTotal)}</span></div>
                            </>
                          )}
                          <div className="breakdown-row total-debt">
                            <span>{isCloudCredit ? 'Saldo vigente:' : 'Quedó a deber:'}</span>
                            <span>{isCloudCredit && (sale.saldoPendiente === null || sale.saldoPendiente === undefined)
                              ? 'Sin conciliar por nota' : formatMoneyValue(sale.saldoPendiente)}</span>
                          </div>
                        </div>
                      )}

                      <div className="details-actions">
                        {/* Aquí podrías poner botones futuros como "Reimprimir Ticket" */}
                        <small className="transaction-hash">ID: {sale.id}</small>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
