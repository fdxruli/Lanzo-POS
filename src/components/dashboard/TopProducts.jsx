// src/components/dashboard/TopProducts.jsx
import { useMemo, useState } from 'react';
import { AlertTriangle, Crown, DollarSign, Package, TrendingUp } from 'lucide-react';
import Big from 'big.js';
import { aggregateProductStatsWithCoverage } from '../../services/reports/productStats';
import './TopProducts.css';

const PRODUCT_VIEWS = {
  quantity: {
    label: 'Unidades',
    title: 'Productos con más unidades',
    icon: TrendingUp,
    empty: 'Los productos con mayor rotación aparecerán aquí'
  },
  revenue: {
    label: 'Importe',
    title: 'Productos por importe de venta',
    icon: DollarSign,
    empty: 'No hay importes de producto acreditados para ordenar en este período'
  }
};

const currencyFormatter = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' });
const formatCurrency = (value) => currencyFormatter.format(value);

const formatQuantity = (value) => {
  const quantity = Number(value || 0);
  return Number.isInteger(quantity) ? String(quantity) : quantity.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
};

const compareByIdentity = (left, right) => (
  String(left.id).localeCompare(String(right.id)) || String(left.name).localeCompare(String(right.name))
);

const getCoverageMessage = (coverage, view) => {
  const incomplete = view === 'quantity' ? !coverage.completeForQuantity : !coverage.completeForRevenue;
  if (!incomplete) return '';

  const parts = [];
  if (view === 'quantity' && coverage.unknownQuantityLines) {
    parts.push(`${coverage.unknownQuantityLines} línea${coverage.unknownQuantityLines === 1 ? '' : 's'} sin cantidad válida`);
  }
  if (view === 'revenue' && coverage.unknownRevenueSales) {
    parts.push(`${coverage.unknownRevenueSales} venta${coverage.unknownRevenueSales === 1 ? '' : 's'} sin conciliación por producto`);
  }
  if (coverage.unidentifiedProductLines) {
    parts.push(`${coverage.unidentifiedProductLines} línea${coverage.unidentifiedProductLines === 1 ? '' : 's'} sin identidad de producto`);
  }
  if (coverage.salesWithoutItems) {
    parts.push(`${coverage.salesWithoutItems} venta${coverage.salesWithoutItems === 1 ? '' : 's'} sin partidas`);
  }
  if (coverage.missingProductNameLines) {
    parts.push(`${coverage.missingProductNameLines} línea${coverage.missingProductNameLines === 1 ? '' : 's'} sin nombre guardado`);
  }

  return `${parts.join('; ') || 'Faltan datos de producto'}. El orden es parcial y no se puede confirmar el primer lugar.`;
};

export default function TopProducts({ sales = [], limit = 5, rankingData = null }) {
  const [activeView, setActiveView] = useState('quantity');
  const localRanking = useMemo(
    () => aggregateProductStatsWithCoverage(sales),
    [sales]
  );
  const { products: productStats, coverage } = localRanking;

  const topProducts = useMemo(() => {
    const maxProducts = Math.min(Math.max(Number(limit) || 5, 1), 5);
    if (rankingData) {
      const rows = activeView === 'quantity' ? rankingData.byQuantity : rankingData.byRevenue;
      return (Array.isArray(rows) ? rows : []).slice(0, maxProducts);
    }

    const ordered = productStats.slice();
    if (activeView === 'revenue') {
      const knownRevenue = ordered
        .filter((product) => product.revenue !== null)
        .sort((left, right) => (right.revenueCents - left.revenueCents) || compareByIdentity(left, right))
      const unknownRevenue = ordered
        .filter((product) => product.revenue === null)
        .sort(compareByIdentity);
      return [...knownRevenue, ...unknownRevenue]
        .slice(0, maxProducts);
    }

    return ordered
      .sort((left, right) => Number(left.hasUnknownQuantity) - Number(right.hasUnknownQuantity) || new Big(right.quantityExact).cmp(left.quantityExact) || compareByIdentity(left, right))
      .slice(0, maxProducts);
  }, [activeView, limit, productStats, rankingData]);

  const activeConfig = PRODUCT_VIEWS[activeView];
  const HeaderIcon = activeConfig.icon;
  const effectiveCoverage = rankingData?.coverage || coverage;
  const coverageMessage = getCoverageMessage(effectiveCoverage, activeView);
  const orderIncomplete = activeView === 'quantity'
    ? !effectiveCoverage.completeForQuantity
    : !effectiveCoverage.completeForRevenue;

  return (
    <div className="top-products-container">
      <div className="top-products-header">
        <div className="top-products-title">
          <HeaderIcon size={20} />
          <h3>{activeConfig.title}</h3>
        </div>
        <div className="top-products-tabs" role="group" aria-label="Orden de productos">
          {Object.entries(PRODUCT_VIEWS).map(([key, config]) => (
            <button
              key={key}
              type="button"
              className={`top-products-tab ${activeView === key ? 'active' : ''}`}
              aria-pressed={activeView === key}
              onClick={() => setActiveView(key)}
            >
              {config.label}
            </button>
          ))}
        </div>
      </div>

      {coverageMessage && (
        <div className="top-products-coverage" role="status">
          <AlertTriangle size={16} aria-hidden="true" />
          <span><strong>Cobertura incompleta.</strong> {coverageMessage}</span>
        </div>
      )}

      {topProducts.length === 0 ? (
        <div className="top-products-empty">
          <Package size={40} strokeWidth={1.5} />
          <p>{orderIncomplete ? 'No se puede ordenar el ranking con cobertura completa.' : activeConfig.empty}</p>
        </div>
      ) : (
        <div className="top-products-list">
          {topProducts.map((product, index) => {
            const confirmedLeader = index === 0 && !orderIncomplete;
            return (
              <div
                key={product.id}
                className={`top-product-item ${confirmedLeader ? 'top-product-gold' : ''}`}
              >
                <div className="top-product-rank">
                  {confirmedLeader ? (
                    <Crown size={20} className="crown-icon" aria-hidden="true" />
                  ) : (
                    <span className="rank-number">{orderIncomplete ? '–' : '#' + (index + 1)}</span>
                  )}
                </div>

                {product.image ? (
                  <img src={product.image} alt="" className="top-product-image" loading="lazy" />
                ) : (
                  <div className="top-product-image-placeholder" aria-hidden="true">
                    <Package size={20} />
                  </div>
                )}

                <div className="top-product-info">
                  <span className="top-product-name">{product.name}</span>
                  <span className="top-product-qty">{product.quantity === null || product.quantity === undefined
                    ? 'Cantidad no disponible'
                    : `${formatQuantity(product.quantity)} unid.`}</span>
                  {product.hasUnknownRevenueAttribution && (
                    <span className="top-product-warning">Importe no disponible: partidas o descuentos sin conciliar</span>
                  )}
                </div>

                <div className="top-product-revenue">
                  {product.revenue === null ? 'Ingreso no disponible' : formatCurrency(product.revenue)}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
