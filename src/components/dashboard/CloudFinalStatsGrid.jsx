import {
  Activity,
  AlertTriangle,
  DollarSign,
  ShoppingBag,
  Ticket,
  TrendingUp
} from 'lucide-react';
import './StatsGrid.css';
import { CLOUD_STATS_PERIODS, cloudReportMatchesRange, describeCloudStatsRange } from '../../services/reports/dashboardPeriodRange';
import {
  getCloudFinalDashboardMetrics,
  isCloudFinalSource
} from '../../services/reports/cloudFinalDashboardMetrics';
import { Money } from '../../utils/moneyMath';
import DashboardCustomerFilter from './DashboardCustomerFilter';

const currencyFormatter = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' });
const numberFormatter = new Intl.NumberFormat('es-MX', { maximumFractionDigits: 1 });

const formatCurrency = (value) => currencyFormatter.format(value);
const formatNumber = (value) => numberFormatter.format(value);
const formatPercent = (value) => `${value.toFixed(1)}%`;

const readMetric = (obj, keys = []) => {
  for (const key of keys) {
    const raw = obj?.[key];
    if (raw === null || raw === undefined || raw === '') continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return { has: true, value };
  }
  return { has: false, value: null };
};

const readText = (obj, keys = [], fallback = '') => {
  for (const key of keys) {
    const value = obj?.[key];
    if (value !== undefined && value !== null && String(value).trim() !== '') return String(value);
  }
  return fallback;
};

const getProfitNote = (profitStatus) => {
  const status = String(profitStatus || '').toLowerCase();
  if (status === 'definitive') return 'Utilidad definitiva';
  if (status === 'estimated') return 'Utilidad estimada';
  if (status === 'incomplete') return 'Costos incompletos';
  return 'Utilidad calculada';
};

const MetricCard = ({ label, value, note, icon = <Activity size={18} className="icon-muted" />, warning = false }) => (
  <div className={`stat-card-modern small-card ${warning ? 'card-warning-state' : ''}`}>
    <div className="card-header-small">
      <span className="card-label">{label}</span>
      {icon}
    </div>
    <div className="card-value-small">{value}</div>
    {note && <small className="text-muted">{note}</small>}
  </div>
);

const metricDisplay = (metric, formatter) => {
  if (metric.status === 'complete') return formatter(metric.value);
  if (metric.status === 'incomplete') return 'Incompleto';
  return 'No disponible';
};

const getNetSalesNote = (metric) => {
  if (metric.status === 'complete') return 'Importe de ventas Cloud confirmadas, después de cancelaciones.';
  if (metric.reason === 'net_sales_not_in_report') return 'El reporte oficial no incluyó el total de ventas para este período.';
  if (metric.reason === 'negative_net_sales_total') return 'El total de ventas reportado no es válido y requiere revisión.';
  return 'Cloud no confirmó un total oficial de ventas para este período y alcance.';
};

const getCollectedNote = (metric) => {
  if (metric.status === 'complete') return 'Dinero recibido: pagos iniciales de ventas vigentes y abonos posteriores del período.';
  if (metric.reason === 'cloud_collections_coverage_incomplete') {
    return 'Falta conciliar el cobro inicial o los abonos del período.';
  }
  if (metric.reason === 'cancellation_or_reversal_requires_detail') {
    return 'Hay cancelaciones o devoluciones; falta conciliar los reversos antes de certificar cobros.';
  }
  if (metric.reason === 'reversal_metrics_not_in_report') return 'El reporte no incluyó los importes necesarios para comprobar cancelaciones y devoluciones.';
  if (metric.reason === 'payment_breakdown_not_in_report') return 'El reporte no incluyó el desglose confirmado por medio de pago.';
  if (metric.reason === 'credit_payment_totals_do_not_reconcile') return 'Los abonos a crédito no cuadran con los pagos iniciales del período.';
  return 'Cloud no confirmó un desglose completo de cobros para este período y alcance.';
};

const readOptionalMoney = (overview, keys) => {
  const metric = readMetric(overview, keys);
  return metric.has ? formatCurrency(metric.value) : 'Sin dato';
};

export default function CloudFinalStatsGrid({
  reportData = null,
  reportSource = null,
  creditHistoryReport = null,
  scope = 'mine',
  period = 'today',
  onPeriodChange = () => {},
  requestedRange = null,
  businessTimezone = null,
  isLoading = false,
  customers = [],
  customerId = null,
  customerName = '',
  onCustomerChange = () => {},
  customerFilterDisabledReason = '',
  statsCustomerContextKey = null
}) {
  const reportFailed = reportData?.success === false;
  const source = reportSource || reportData?.source || {};
  const cloudFinalSource = !reportFailed && isCloudFinalSource(source)
    && source.mode === 'cloud_final' && source.stale === false;
  const rangeMatches = cloudReportMatchesRange(reportData, requestedRange);
  const requestContext = reportData?.statsRequestContext || {};
  const reportScope = reportData?.scope || reportData?.raw?.scope || null;
  const scopeMatches = reportScope === scope;
  const customerContextMatches = statsCustomerContextKey
    ? requestContext.customerId === customerId
      && requestContext.scope === scope
      && requestContext.contextKey === statsCustomerContextKey
      && requestContext.dateFrom === requestedRange?.dateFrom
      && requestContext.dateTo === requestedRange?.dateTo
      && requestContext.cacheContextKey === statsCustomerContextKey
    : !customerId;
  const verifiedReport = !isLoading && !reportFailed && cloudFinalSource && rangeMatches && scopeMatches && customerContextMatches
    ? reportData
    : null;
  const finalOverview = verifiedReport ? (verifiedReport.overview || verifiedReport.summary || verifiedReport) : {};
  const metrics = getCloudFinalDashboardMetrics(verifiedReport, {
    creditHistoryReport,
    scope,
    customerId,
    expectedContextKey: statsCustomerContextKey
  });
  const initialTender = [
    ['Efectivo', readMetric(finalOverview, ['cash_sales_total', 'cashSalesTotal'])],
    ['Tarjeta', readMetric(finalOverview, ['card_sales_total', 'cardSalesTotal'])],
    ['Transferencia', readMetric(finalOverview, ['transfer_sales_total', 'transferSalesTotal'])]
  ];
  const initialTenderReconciles = metrics.initialCollected?.status === 'complete'
    && initialTender.every(([, metric]) => metric.has && metric.value >= 0)
    && initialTender.reduce((cents, [, metric]) => cents + Money.toCents(metric.value), 0)
      === Money.toCents(metrics.initialCollected.value);
  const grossSales = readOptionalMoney(finalOverview, ['gross_sales_total', 'grossSalesTotal']);
  const cancelledSales = readOptionalMoney(finalOverview, ['cancelled_sales_total', 'cancelledSalesTotal']);
  const cogs = readOptionalMoney(finalOverview, ['cogs_total', 'cogsTotal']);
  const profit = readMetric(finalOverview, ['gross_profit_total', 'grossProfitTotal']);
  const grossMargin = readMetric(finalOverview, ['gross_margin_percent', 'grossMarginPercent']);
  const netSalesCount = readMetric(finalOverview, ['net_sales_count', 'netSalesCount']);
  const averageTicket = readMetric(finalOverview, ['average_ticket', 'averageTicket']);
  const profitStatus = readText(finalOverview, ['profit_status', 'profitStatus'], 'unknown');
  const sourceLabel = isLoading ? 'Actualizando' : verifiedReport
    ? 'Cloud oficial'
    : 'Cloud no confirmado';
  const periodLabel = `Fechas: ${describeCloudStatsRange(requestedRange, businessTimezone)}${businessTimezone ? ` · ${businessTimezone}` : ''}.`;
  const reportedRange = reportData?.dateRange || reportData?.date_range || reportData?.raw?.date_range || {};
  const reportedFrom = reportedRange.date_from || reportedRange.start || reportedRange.from || reportedRange.dateFrom;
  const reportedTo = reportedRange.date_to || reportedRange.end || reportedRange.to || reportedRange.dateTo;
  const receivedRangeLabel = Number.isFinite(Date.parse(reportedFrom)) && Number.isFinite(Date.parse(reportedTo))
    ? describeCloudStatsRange({ dateFrom: reportedFrom, dateTo: reportedTo }, businessTimezone)
    : 'no informado';
  const scopeLabel = `Alcance consultado: ${scope === 'license' ? 'Negocio' : 'Mi actividad / este dispositivo'}.`;

  return (
    <div className="stats-container-wrapper">
      <div className="stats-header-controls">
        <div className="stats-header-title">
          <h3>Resumen de Negocio</h3>
          <p className="stats-subtitle">
            <Activity size={16} /> Ventas y cobros del período seleccionado.
          </p>
          <small className="text-muted">
            {periodLabel} {scopeLabel} Cliente: {customerId ? customerName : 'Todos los clientes'}.
          </small>
          <div className="card-mini-stats card-mini-stats--inline">
            <span className="mini-stat-pill">{sourceLabel}</span>
          </div>
        </div>
        <div className="stats-controls-stack">
          <div className="time-filter-scroll" role="group" aria-label="Período de estadísticas Cloud">
            {CLOUD_STATS_PERIODS.map(({ key, label }) => (
              <button key={key} type="button" className={`filter-pill ${period === key ? 'active' : ''}`}
                aria-pressed={period === key} onClick={() => onPeriodChange(key)}>{label}</button>
            ))}
          </div>
          <DashboardCustomerFilter
            customers={customers}
            value={customerId}
            onChange={onCustomerChange}
            disabledReason={customerFilterDisabledReason}
          />
        </div>
      </div>

      {isLoading && <p className="text-muted" role="status">Consultando estadísticas de {CLOUD_STATS_PERIODS.find(({ key }) => key === period)?.label || 'Cloud'}…</p>}
      {!isLoading && cloudFinalSource && !rangeMatches && (
        <div className="financial-quality-warning financial-quality-warning--compact" role="status">
          <AlertTriangle size={15} /><span>El rango recibido ({receivedRangeLabel}) no coincide con el seleccionado. No se muestran importes de otro período.</span>
        </div>
      )}

      {!isLoading && cloudFinalSource && rangeMatches && (!scopeMatches || !customerContextMatches) && (
        <div className="financial-quality-warning financial-quality-warning--compact" role="status">
          <AlertTriangle size={15} /><span>No se confirma el alcance o la sesión autorizada del reporte. Sus cifras no están disponibles.</span>
        </div>
      )}

      {!isLoading && reportFailed && (
        <div className="financial-quality-warning financial-quality-warning--compact">
          <AlertTriangle size={15} />
          <span>Cloud no confirmó este reporte. Las cifras financieras no están disponibles.</span>
        </div>
      )}

      {!isLoading && !reportFailed && !cloudFinalSource && (
        <div className="financial-quality-warning financial-quality-warning--compact">
          <AlertTriangle size={15} />
          <span>Cloud no confirmó este reporte. No se muestran cifras locales como ventas o cobros Cloud.</span>
        </div>
      )}

      <div className="stats-grid-modern">
        <div className="stat-card-modern revenue-card">
          <div className="card-icon-wrapper green">
            <DollarSign size={24} />
          </div>
          <div className="card-content">
            <span className="card-label">Ventas netas</span>
            <h2 className="card-value-main">{isLoading ? 'Cargando' : metricDisplay(metrics.netSales, formatCurrency)}</h2>
            <div className="card-mini-stats">
              <span className="mini-stat-pill">Ventas comerciales válidas</span>
            </div>
            <small className="text-muted">{getNetSalesNote(metrics.netSales)}</small>
          </div>
        </div>

        <div className={`stat-card-modern revenue-card stats-primary-card ${metrics.collected.status === 'incomplete' ? 'card-warning-state' : ''}`}>
          <div className="card-content">
            <span className="card-label">Cobrado</span>
            <h2 className="card-value-main">{isLoading ? 'Cargando' : metricDisplay(metrics.collected, formatCurrency)}</h2>
            <small className="text-muted">{getCollectedNote(metrics.collected)}</small>
            {initialTenderReconciles && (
              <ul className="text-muted" aria-label="Cobro inicial por medio">
                {initialTender.map(([label, metric]) => <li key={label}>{label} {formatCurrency(metric.value)}</li>)}
              </ul>
            )}
            {metrics.initialCollected && (
              <small className="text-muted">
                Inicial {metricDisplay(metrics.initialCollected, formatCurrency)} ·
                Abonos {metricDisplay(metrics.laterCollected, formatCurrency)}
              </small>
            )}
          </div>
        </div>

        {verifiedReport && finalOverview.wallet_reporting_available === true && metrics.walletApplied && (
          <MetricCard
            label="Monedero aplicado"
            value={metricDisplay(metrics.walletApplied, formatCurrency)}
            note="Monedero utilizado en ventas vigentes del período."
            warning={metrics.walletApplied.status === 'incomplete'}
          />
        )}

        <MetricCard
          label="Vendido a crédito"
          value={metricDisplay(metrics.creditGenerated, formatCurrency)}
          note={metrics.creditGenerated.status === 'complete'
            ? 'Porción que quedó fiada al realizar las ventas del periodo.'
            : metrics.creditGenerated.reason === 'cloud_sales_history_is_paged'
              ? 'El reporte tiene más ventas de las que caben en el historial cargado; falta el desglose completo.'
              : metrics.creditGenerated.reason === 'cloud_sales_history_not_available'
                ? 'No hay un historial Cloud confirmado completo para separar el crédito del periodo.'
              : metrics.creditGenerated.reason === 'cloud_sales_history_scope_mismatch'
                ? 'El historial Cloud disponible tiene otro alcance; no se mezclan cifras de usuarios o dispositivos.'
                : 'No se puede conciliar con certeza el crédito, el periodo y sus reversos.'}
          icon={<Ticket size={18} className="icon-muted" />}
          warning={metrics.creditGenerated.status !== 'complete'}
        />

        <MetricCard
          label="Pendiente por cobrar"
          value={metricDisplay(metrics.pendingDebt, formatCurrency)}
          note={metrics.pendingDebt.status === 'complete'
            ? `Saldo actual ${customerId ? 'del cliente' : 'del negocio'} · fuera del filtro de fechas.`
            : !cloudFinalSource
            ? 'No hay un reporte Cloud oficial confirmado para este periodo y alcance.'
            : 'Saldo actual no disponible para el alcance de este usuario o dispositivo.'}
          icon={<AlertTriangle size={18} className="icon-muted" />}
        />

        <div className={`stat-card-modern profit-card ${profitStatus === 'incomplete' ? 'card-warning-state' : ''}`}>
          <div className="card-icon-wrapper purple">
            <TrendingUp size={24} />
          </div>
          <div className="card-content">
            <span className="card-label">Ganancia bruta</span>
            <h2 className="card-value-main">{isLoading ? 'Cargando' : profitStatus === 'incomplete' ? 'Incompleto' : profit.has ? formatCurrency(profit.value) : 'No disponible'}</h2>
            <div className="card-mini-stats">
              <span className="mini-stat-pill">Margen: <strong>{profitStatus !== 'incomplete' && grossMargin.has ? formatPercent(grossMargin.value) : 'Sin dato'}</strong></span>
            </div>
            <small className="text-muted">{getProfitNote(profitStatus)}</small>
          </div>
        </div>

        <MetricCard
          label="Ventas"
          value={isLoading ? 'Cargando' : !verifiedReport ? 'No disponible' : netSalesCount.has ? formatNumber(netSalesCount.value) : 'Sin dato'}
          note="Ventas cerradas Cloud"
          icon={<ShoppingBag size={18} className="icon-muted" />}
        />

        <MetricCard
          label="Ticket promedio"
          value={averageTicket.has ? formatCurrency(averageTicket.value) : 'Sin dato'}
          note="Promedio por venta neta"
          icon={<Ticket size={18} className="icon-muted" />}
        />

        <MetricCard label="Ventas brutas" value={isLoading ? 'Cargando' : !verifiedReport ? 'No disponible' : grossSales} note="Antes de cancelaciones" />
        <MetricCard label="Canceladas" value={isLoading ? 'Cargando' : !verifiedReport ? 'No disponible' : cancelledSales} note="No inflan ventas netas" />
        <MetricCard label="Costo de ventas" value={profitStatus === 'incomplete' ? 'Incompleto' : cogs}
          note={profitStatus === 'incomplete' ? 'Faltan costos verificables de unidades vendidas.' : 'Costo de productos vendidos'} />
      </div>
    </div>
  );
}
