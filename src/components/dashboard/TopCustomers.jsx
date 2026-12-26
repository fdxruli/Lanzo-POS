// src/components/dashboard/TopCustomers.jsx
import { useMemo } from 'react';
import { AlertTriangle, Crown, Star, Users } from 'lucide-react';
import { aggregateCustomerPurchaseStats } from '../../services/reports/customerStats';
import './TopCustomers.css';

const currencyFormatter = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' });
const formatCurrency = (value) => currencyFormatter.format(value);

const getCoverageMessage = (coverage) => {
  const unknown = coverage.unknownAmountSales + coverage.missingCustomerIdentitySales + coverage.ambiguousCustomerSales;
  if (unknown <= 0) return '';

  const parts = [];
  if (coverage.unknownAmountSales) {
    parts.push(`${coverage.unknownAmountSales} ${coverage.unknownAmountSales === 1 ? 'venta tiene' : 'ventas tienen'} importe desconocido`);
  }
  if (coverage.missingCustomerIdentitySales) {
    parts.push(`${coverage.missingCustomerIdentitySales} ${coverage.missingCustomerIdentitySales === 1 ? 'venta no tiene' : 'ventas no tienen'} vínculo de cliente`);
  }
  if (coverage.ambiguousCustomerSales) {
    parts.push(`${coverage.ambiguousCustomerSales} ${coverage.ambiguousCustomerSales === 1 ? 'venta tiene' : 'ventas tienen'} identidad o nombre ambiguo`);
  }

  return `${parts.join('; ')}. El orden es parcial y no se puede confirmar el primer lugar.`;
};

export default function TopCustomers({
  customers = [],
  sales = [],
  limit = 5,
  rankingData = null,
  sourceLabel = 'Ventas del período disponibles en este dispositivo.'
}) {
  const localRanking = useMemo(
    () => aggregateCustomerPurchaseStats(sales, customers),
    [customers, sales]
  );
  const ranking = rankingData || localRanking;
  const topCustomers = ranking.rows.slice(0, Math.min(Math.max(Number(limit) || 5, 1), 5));
  const coverageMessage = getCoverageMessage(ranking.coverage);
  const hasIncompleteOrder = !ranking.coverage.complete;

  return (
    <div className="top-customers-container">
      <div className="top-customers-header">
        <div className="top-customers-title">
          <Star size={20} />
          <h3>Clientes con mayor importe de compra</h3>
        </div>
        <small className="text-muted">{sourceLabel}</small>
      </div>

      {coverageMessage && (
        <div className="top-customers-coverage" role="status">
          <AlertTriangle size={16} aria-hidden="true" />
          <span><strong>Cobertura incompleta.</strong> {coverageMessage}</span>
        </div>
      )}

      {topCustomers.length === 0 ? (
        <div className="top-customers-empty">
          <Users size={40} strokeWidth={1.5} />
          <p>{hasIncompleteOrder
            ? 'Hay ventas sin importe o identidad de cliente acreditados en este período.'
            : 'No hay compras asociadas a clientes en este período.'}</p>
        </div>
      ) : (
        <div className="top-customers-list">
          {topCustomers.map((customer, index) => {
            const isConfirmedLeader = index === 0 && !hasIncompleteOrder;
            return (
              <div
                key={customer.customerId}
                className={`top-customer-item ${isConfirmedLeader ? 'top-customer-gold' : ''}`}
              >
                <div className="top-customer-avatar">
                  {isConfirmedLeader ? (
                    <Crown size={24} className="crown-icon" aria-hidden="true" />
                  ) : (
                    <span className="avatar-letter" aria-hidden="true">
                      {customer.name.charAt(0).toLocaleUpperCase('es-MX')}
                    </span>
                  )}
                </div>

                <div className="top-customer-info">
                  <div className="top-customer-name-row">
                    <span className="top-customer-name">{customer.name}</span>
                    {isConfirmedLeader && (
                      <span className="top-customer-badge">
                        <Crown size={12} aria-hidden="true" /> #1
                      </span>
                    )}
                  </div>

                  <div className="top-customer-stats">
                    <span className="top-customer-stat">
                      {customer.orders} {customer.orders === 1 ? 'compra' : 'compras'}
                    </span>
                    <span className="top-customer-divider" aria-hidden="true">•</span>
                    <span className="top-customer-stat-total">
                      {formatCurrency(customer.totalSpent)}{customer.hasPartialAmount ? ' · parcial' : ''}
                    </span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
