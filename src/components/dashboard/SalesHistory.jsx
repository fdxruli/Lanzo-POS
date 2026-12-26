import { useMemo, useState } from 'react';
import { ChevronDown, SlidersHorizontal } from 'lucide-react';
import { salesRepository } from '../../services/db/sales';
import { getReportSourceLabel, REPORT_SOURCE_MODES } from '../../services/reports/reportSourceBadges';
import { formatCurrencyMXN } from '../../utils/formatCurrencyMXN';
import {
  addBusinessCalendarDays,
  businessDateKeyToStart,
  formatBusinessInstant
} from '../../utils/businessTime';
import {
  buildSalesHistoryCsv,
  buildSalesHistoryPrintHtml,
  dedupeSalesByStableId,
  formatSalesHistoryDateRange,
  getSaleInitialFinancialAmounts,
  getSalePaymentStatusCategory,
  getSalePaymentStatusLabel
} from '../../services/reports/salesHistoryExport';
import {
  getSaleDisplayReference,
  getSaleOperationalFolio,
  getSaleSecondaryReference,
  isEcommerceSale,
  saleMatchesReference
} from '../../services/sales/saleReference';
import HistoricalSaleReceiptDialog from './HistoricalSaleReceiptDialog';
import './SalesHistory.css';
import './SalesHistory.reconciliation.css';

const toText = (value) => String(value || '').trim().toLowerCase();

const getSaleKey = (sale, index) => sale?.cloudSaleId || sale?.cloud_sale_id || sale?.id || `sale-without-id-${index}`;

const isSplitParentSale = (sale = {}) => (
  sale.type === 'split_parent' ||
  sale.saleType === 'split_parent' ||
  sale.sale_type === 'split_parent' ||
  sale.orderType === 'split_parent' ||
  sale.order_type === 'split_parent' ||
  (Array.isArray(sale.splitChildIds) && sale.splitChildIds.length > 0) ||
  (Array.isArray(sale.split_child_ids) && sale.split_child_ids.length > 0) ||
  Boolean(sale.splitGroupId && sale.splitSettledAt)
);

const canOpenHistoricalReceiptForSale = (sale = {}, isCloudFinal = false) => {
  const receiptStatus = String(sale.historicalReceiptEvidence?.statusKnown === false
    ? ''
    : (sale.status || sale.sale_status || '')).trim().toLowerCase();
  const receiptPaymentStatus = String(sale.paymentStatus || sale.payment_status || '').trim().toLowerCase();
  return !isSplitParentSale(sale)
    && !['shadow', 'shadow_history'].includes(getSourceMode(sale))
    && ['closed', 'completed', 'cancelled', 'canceled'].includes(receiptStatus)
    && !['pending', 'failed', 'rejected', 'unconfirmed', 'unpaid_pending'].includes(receiptPaymentStatus)
    && !(isCloudFinal && sale.sourceModeKnown === false);
};

const isCostMissing = (value) => (
  value === null ||
  value === undefined ||
  value === '' ||
  Number(value) === 0 ||
  Number.isNaN(Number(value))
);

const readFirst = (...values) => {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value).trim() !== '') return value;
  }
  return '';
};

const getSaleTimestamp = (sale = {}) => readFirst(sale.timestamp, sale.soldAt, sale.sold_at, sale.createdAt, sale.created_at);

const getCustomerLabel = (sale = {}) => (
  sale.customerName ||
  sale.customer_name ||
  sale.customer?.name ||
  sale.customerSnapshot?.name ||
  sale.customerId ||
  ''
);

const getPaymentLabel = (sale = {}) => (
  sale.paymentMethod ||
  sale.payment_method ||
  sale.paymentSummary?.method ||
  ''
);

const getSourceMode = (sale = {}) => String(sale.sourceMode || sale.source_mode || '').toLowerCase();

const getSaleStatus = (sale = {}) => {
  const status = String(sale.status || '').toLowerCase();
  const fulfillmentStatus = String(sale.fulfillmentStatus || sale.fulfillment_status || '').toLowerCase();
  if (status === 'cancelled' || fulfillmentStatus === 'cancelled') return 'cancelled';
  if (status === 'open' || fulfillmentStatus === 'open') return 'open';
  if (status === 'closed' || fulfillmentStatus === 'closed') return 'closed';
  return status || fulfillmentStatus || 'completed';
};

const formatDateForDisplay = (value, timeZone) => {
  if (!value) return 'Fecha no disponible';
  return formatBusinessInstant(value, timeZone) || 'Fecha no disponible';
};

const getPaymentMethodFilterLabel = (sale = {}) => String(
  sale.paymentMethod || sale.payment_method || sale.paymentSummary?.method || ''
).trim();

const getSaleOperationalStatusLabel = (status) => ({
  completed: 'Completada',
  closed: 'Cerrada',
  cancelled: 'Cancelada',
  open: 'Abierta'
}[status] || 'Desconocida');

const PAYMENT_STATUS_FILTER_LABELS = Object.freeze({
  paid: 'Pagada',
  credit: 'Fiada',
  mixed_credit: 'Pago mixto con crédito',
  partial: 'Parcialmente pagada',
  cancelled: 'Cancelada',
  unknown: 'Estado desconocido'
});

const buildCancellationSummary = (sale = {}) => {
  if (getSaleStatus(sale) !== 'cancelled') return null;

  const disposition = Array.isArray(sale.cancellationDisposition)
    ? sale.cancellationDisposition
    : [];
  const restockCount = disposition.filter((entry) => entry.action === 'RESTOCK').length;
  const wasteCount = disposition.filter((entry) => entry.action === 'WASTE').length;
  const noReturnCount = disposition.filter((entry) => entry.action === 'NO_RETURN').length;
  const cloudReversals = [
    sale.cashReversalStatus || sale.cash_reversal_status ? `Caja: ${sale.cashReversalStatus || sale.cash_reversal_status}` : null,
    sale.inventoryReversalStatus || sale.inventory_reversal_status ? `Inventario: ${sale.inventoryReversalStatus || sale.inventory_reversal_status}` : null,
    sale.creditReversalStatus || sale.credit_reversal_status ? `Credito: ${sale.creditReversalStatus || sale.credit_reversal_status}` : null
  ].filter(Boolean);

  return {
    cancelledBy: sale.cancelledBy || sale.cancelled_by || sale.actorName || 'No registrado',
    cancelReason: sale.cancelReason || sale.cancel_reason || sale.deletedReason || 'Sin motivo',
    inventoryText: sale.inventoryRestored
      ? `Stock devuelto (${restockCount || 'parcial'})`
      : (cloudReversals.length ? cloudReversals.join(' | ') : 'Stock no devuelto'),
    wasteText: sale.cancellationWasteRecordIds?.length
      ? `${sale.cancellationWasteRecordIds.length} merma(s) registrada(s)`
      : (wasteCount ? `${wasteCount} item(s) enviados a merma` : 'Sin merma'),
    dispositionText: [
      restockCount ? `${restockCount} reposicion` : null,
      wasteCount ? `${wasteCount} merma` : null,
      noReturnCount ? `${noReturnCount} sin retorno` : null
    ].filter(Boolean).join(' | ') || (cloudReversals.length ? 'Reversas cloud aplicadas' : 'Sin plan detallado')
  };
};

const isEffectApplied = (status) => String(status || '').toLowerCase() === 'applied';

const buildCloudBadges = (sale = {}, isCloudFinal = false) => {
  if (!isCloudFinal) return [];

  const status = getSaleStatus(sale);
  const badges = [];

  if (status === 'closed') badges.push({ label: 'Cerrada', tone: 'success' });
  if (status === 'cancelled') badges.push({ label: 'Cancelada', tone: 'danger' });

  if (isEffectApplied(sale.cashEffectStatus || sale.cash_effect_status)) badges.push({ label: 'Caja aplicada', tone: 'cloud' });
  if (isEffectApplied(sale.inventoryEffectStatus || sale.inventory_effect_status)) badges.push({ label: 'Inventario aplicado', tone: 'cloud' });
  if (isEffectApplied(sale.creditEffectStatus || sale.credit_effect_status)) badges.push({ label: 'Credito aplicado', tone: 'cloud' });

  const hasReversals = [
    sale.cashReversalStatus || sale.cash_reversal_status,
    sale.inventoryReversalStatus || sale.inventory_reversal_status,
    sale.creditReversalStatus || sale.credit_reversal_status
  ].some(isEffectApplied);
  if (hasReversals) badges.push({ label: 'Reversas aplicadas', tone: 'danger' });

  return badges;
};

const getUiBadgeTone = (tone) => {
  if (tone === 'danger') return 'ui-badge--danger';
  if (tone === 'success') return 'ui-badge--success';
  if (tone === 'warning') return 'ui-badge--warning';
  return 'ui-badge--info';
};

const getCloudActionState = (sale = {}, isCloudFinal = false) => {
  const status = getSaleStatus(sale);
  const sourceMode = getSourceMode(sale);

  if (!isCloudFinal) {
    return {
      disabled: false,
      action: status === 'cancelled' ? 'archive' : 'cancel',
      label: status === 'cancelled' ? 'Mover a papelera' : `Cancelar ${isSplitParentSale(sale) ? 'origen' : 'venta'}`,
      title: ''
    };
  }

  if (status === 'cancelled' && sourceMode === 'cloud_committed') {
    return {
      disabled: false,
      action: 'recover',
      label: 'Consultar cancelación',
      title: 'Consulta el recibo de una cancelación anterior.'
    };
  }

  if (status === 'closed' && sourceMode === 'cloud_committed') {
    return {
      disabled: false,
      action: 'cancel',
      label: 'Cancelar venta cloud',
      title: 'Usa el flujo seguro de cancelacion cloud 6E.'
    };
  }

  return {
    disabled: true,
    action: 'none',
    label: 'Solo consulta',
    title: sourceMode === 'shadow' || sourceMode === 'legacy_imported'
      ? 'Esta venta no tiene efectos cloud reales; no se cancela desde el flujo cloud.'
      : 'Solo se pueden cancelar ventas cloud cerradas.'
  };
};

const getItems = (sale = {}) => (Array.isArray(sale.items) ? sale.items : []);

const getLaboratoryIdentity = (item = {}) => {
  const id = String(item.laboratoryIdSnapshot ?? item.laboratory_id_snapshot
    ?? item.laboratoryId ?? item.laboratory_id ?? '').trim();
  const name = String(item.laboratoryNameSnapshot ?? item.laboratory_name_snapshot
    ?? item.laboratoryName ?? item.laboratory_name ?? '').trim();
  const source = String(item.laboratorySnapshotSource ?? item.laboratory_snapshot_source
    ?? item.laboratorySource ?? item.laboratory_source ?? '').trim();
  const label = name
    ? (id ? name : `Sin identidad verificada · ${name}`)
    : 'Laboratorio no verificable';
  return { id, name, source: source || (id || name ? 'operation_snapshot' : 'unknown'), label };
};

const groupSaleItemsByLaboratory = (items = []) => {
  const groups = new Map();
  items.forEach((item, index) => {
    const identity = getLaboratoryIdentity(item);
    const key = identity.id ? `id:${identity.id}` : `unknown:${identity.label}:${identity.source}`;
    if (!groups.has(key)) groups.set(key, { key, label: identity.label, items: [] });
    groups.get(key).items.push({ item, index });
  });
  return Array.from(groups.values());
};

const getItemTechnicalReference = (item = {}) => {
  const explicitReference = readFirst(
    item.lineId,
    item.line_id,
    item.cartLineId,
    item.cart_line_id,
    item.orderItemId,
    item.order_item_id,
    item.localLineId,
    item.local_line_id,
    item.sourceLineId,
    item.source_line_id,
    item.metadata?.lineId,
    item.metadata?.cartLineId,
    item.metadata?.localLineId,
    item.metadata?.sourceLineId
  );
  if (explicitReference) return explicitReference;

  const itemId = readFirst(item.id);
  const productId = readFirst(item.productId, item.product_id, item.parentId);
  return itemId && itemId !== productId ? itemId : '';
};

const getItemRecordedAmount = (item = {}) => readFirst(
  item.lineTotal,
  item.line_total,
  item.exactTotal,
  item.exact_total
);

const getSaleTechnicalReference = (sale = {}) => readFirst(
  sale.financialIntentId,
  sale.financial_intent_id,
  sale.cloudSaleId,
  sale.cloud_sale_id,
  sale.id
);

const DEFAULT_FILTERS = {
  query: '',
  dateFrom: '',
  dateTo: '',
  paymentMethod: 'all',
  paymentStatus: 'all',
  status: 'all',
  split: 'all'
};

export default function SalesHistory({
  savedFilters,
  onFiltersChange,
  sales,
  onDeleteSale,
  onArchiveSale,
  onNext,
  onPrev,
  hasMore = false,
  currentPageIndex = 0,
  isLoading = false,
  source = null,
  reportSource = null,
  isCloudFinal = false,
  canManageRefunds = false,
  totalCount = null,
  queryScope = null,
  dateRange = null,
  error = null,
  businessName = '',
  businessTimezone = null,
  isPharmacyBusiness = false,
  laboratories = [],
  laboratoryId = '',
  onLaboratoryChange = null,
  salesHistoryContextKey = null,
  historicalReceiptService = undefined
}) {
  const [expandedSplits, setExpandedSplits] = useState({});
  const [receiptSale, setReceiptSale] = useState(null);
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(false);
  const [exportError, setExportError] = useState('');
  const [exportNotice, setExportNotice] = useState('');
  const [localFilters, setLocalFilters] = useState(DEFAULT_FILTERS);
  const filters = savedFilters ?? localFilters;
  const setFilters = onFiltersChange ?? setLocalFilters;
  const activeLaboratoryId = isPharmacyBusiness ? laboratoryId : '';

  const effectiveSource = source || reportSource || {};
  const effectiveIsCloudFinal = Boolean(isCloudFinal || effectiveSource.final === true || effectiveSource.mode === REPORT_SOURCE_MODES.CLOUD_FINAL);
  const sourceWarnings = Array.isArray(effectiveSource.warnings) ? effectiveSource.warnings : [];

  const mainSales = useMemo(
    () => dedupeSalesByStableId((sales || []).filter((sale) => !sale.splitParentId)),
    [sales]
  );

  const paymentMethods = useMemo(() => (
    Array.from(mainSales.reduce((methods, sale) => {
      const method = getPaymentMethodFilterLabel(sale);
      if (method) methods.add(method);
      return methods;
    }, new Set())).sort()
  ), [mainSales]);

  const filteredSales = useMemo(() => {
    const query = toText(filters.query);
    const from = filters.dateFrom ? businessDateKeyToStart(filters.dateFrom, businessTimezone) : null;
    const toStart = filters.dateTo ? businessDateKeyToStart(filters.dateTo, businessTimezone) : null;
    const toExclusive = toStart ? addBusinessCalendarDays(toStart, 1, businessTimezone) : null;
    const fromMs = from?.getTime() ?? null;
    const toExclusiveMs = toExclusive?.getTime() ?? null;

    return mainSales.filter((sale) => {
      const saleTime = Date.parse(getSaleTimestamp(sale));
      const splitParent = isSplitParentSale(sale);
      const status = getSaleStatus(sale);
      const items = getItems(sale);
      const haystack = [
        sale.id,
        sale.cloudSaleId,
        sale.folio,
        sale.cloudFolio,
        sale.ecommerceOrderCode,
        sale.ecommerce_order_code,
        getCustomerLabel(sale),
        getPaymentMethodFilterLabel(sale),
        sale.total
      ].map(toText).join(' ');

      if (query && !haystack.includes(query) && !saleMatchesReference(sale, query)) return false;
      if ((fromMs !== null || toExclusiveMs !== null) && !Number.isFinite(saleTime)) return false;
      if (fromMs !== null && saleTime < fromMs) return false;
      if (toExclusiveMs !== null && saleTime >= toExclusiveMs) return false;
      if (filters.paymentMethod !== 'all' && getPaymentMethodFilterLabel(sale) !== filters.paymentMethod) return false;
      if (filters.paymentStatus !== 'all' && getSalePaymentStatusCategory(sale) !== filters.paymentStatus) return false;
      if (filters.status !== 'all' && status !== filters.status) return false;
      if (filters.split === 'split' && !splitParent) return false;
      if (filters.split === 'regular' && splitParent) return false;
      if (activeLaboratoryId && !items.some((item) => {
        const identity = getLaboratoryIdentity(item);
        return activeLaboratoryId === '__unknown__' ? !identity.id : identity.id === String(activeLaboratoryId);
      })) return false;

      return true;
    });
  }, [activeLaboratoryId, businessTimezone, filters, mainSales]);

  const receiptSelectionIsCurrent = (selectedId, requestedContextKey, requestedSourceMode, selectedSale = null) => {
    if (requestedContextKey !== salesHistoryContextKey
      || String(effectiveSource.mode || '') !== String(requestedSourceMode || '')) return false;
    const saleHasId = (sale = {}) => {
      const durableId = requestedSourceMode === 'cloud_final' || requestedSourceMode === 'cache'
        ? sale.cloudSaleId || sale.cloud_sale_id || sale.id
        : sale.localSaleId || sale.local_sale_id || sale.id;
      return String(durableId || '') === String(selectedId || '');
    };
    if (filteredSales.some(saleHasId)) return true;
    if (requestedSourceMode !== 'local' || !selectedSale?.splitParentId) return false;
    const parent = filteredSales.find((sale) => (
      String(sale.id || '') === String(selectedSale.splitParentId)
      && (sale.splitChildIds || []).some((childId) => String(childId) === String(selectedId))
    ));
    const expanded = parent ? expandedSplits[parent.id] : null;
    return Boolean(expanded && !expanded.loading && expanded.children?.some((child) => (
      String(child.id || '') === String(selectedId)
      && String(child.splitParentId || '') === String(parent.id)
    )));
  };

  const activeFilters = useMemo(() => {
    const active = [];
    if (filters.query.trim()) active.push(`Búsqueda: ${filters.query.trim()}`);
    if (filters.dateFrom) active.push(`Desde ${filters.dateFrom}`);
    if (filters.dateTo) active.push(`Hasta ${filters.dateTo}`);
    if (filters.paymentMethod !== 'all') active.push(`Método: ${filters.paymentMethod}`);
    if (filters.paymentStatus !== 'all') active.push(`Pago: ${PAYMENT_STATUS_FILTER_LABELS[filters.paymentStatus]}`);
    if (filters.status !== 'all') active.push(`Venta: ${getSaleOperationalStatusLabel(filters.status)}`);
    if (filters.split === 'split') active.push('Ventas divididas');
    if (filters.split === 'regular') active.push('Ventas sin dividir');
    if (activeLaboratoryId) {
      const name = activeLaboratoryId === '__unknown__'
        ? 'Sin identidad histórica verificable'
        : laboratories.find((row) => String(row.id) === String(activeLaboratoryId))?.name || 'Laboratorio';
      active.push(`Laboratorio: ${name}`);
    }
    return active;
  }, [activeLaboratoryId, filters, laboratories]);

  const normalizedTotalCount = totalCount !== null && totalCount !== undefined && totalCount !== ''
    && Number.isFinite(Number(totalCount)) && Number(totalCount) >= 0
    ? Number(totalCount)
    : null;
  const scopeLabel = queryScope === 'license'
    ? 'Negocio, según permisos actuales'
    : queryScope === 'mine'
      ? 'Mis ventas, según permisos actuales'
      : effectiveIsCloudFinal ? 'Alcance no confirmado' : 'Datos visibles de este dispositivo';
  const sourceLabel = effectiveSource.mode
    ? `${getReportSourceLabel(effectiveSource)}${effectiveSource.stale ? ' (snapshot desactualizado)' : ''}`
    : (isLoading ? 'Esperando consulta' : 'Origen no informado');
  const pageNumber = currentPageIndex + 1;
  const periodLabel = formatSalesHistoryDateRange(dateRange, businessTimezone);
  const coverageLabel = `Solo página ${pageNumber}: ${filteredSales.length} de ${mainSales.length} registro(s) cargado(s) tras los filtros de consulta y locales`;
  const exportMetadata = {
    isPharmacyBusiness,
    pageIndex: currentPageIndex,
    pageLoadedCount: mainSales.length,
    exportedCount: filteredSales.length,
    totalCount: normalizedTotalCount,
    dateRange,
    period: periodLabel,
    activeFilters,
    scopeLabel,
    sourceLabel,
    businessName,
    businessTimezone,
    coverageLabel
  };

  const updateFilter = (key, value) => {
    setFilters((current = DEFAULT_FILTERS) => ({ ...current, [key]: value }));
  };

  const toggleSplitView = async (sale) => {
    const saleId = sale.id;
    if (!saleId) return;

    if (expandedSplits[saleId]) {
      const newState = { ...expandedSplits };
      delete newState[saleId];
      setExpandedSplits(newState);
      return;
    }

    setExpandedSplits((prev) => ({
      ...prev,
      [saleId]: { loading: true, children: [], error: null }
    }));

    try {
      const childIds = sale.splitChildIds || [];
      const childRecords = await salesRepository.getSalesByIds(childIds);

      setExpandedSplits((prev) => ({
        ...prev,
        [saleId]: { loading: false, children: childRecords, error: null }
      }));
    } catch {
      setExpandedSplits((prev) => ({
        ...prev,
        [saleId]: { loading: false, children: [], error: 'Error al cargar tickets hijos' }
      }));
    }
  };

  const exportCsv = () => {
    setExportError('');
    setExportNotice('');
    try {
      const csv = buildSalesHistoryCsv(filteredSales, exportMetadata);
      const blob = new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `historial-ventas-pagina-${pageNumber}-${new Date().toISOString().slice(0, 10)}.csv`;
      link.hidden = true;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportNotice('Se solicitó la descarga CSV de esta página.');
    } catch {
      setExportError('No se pudo iniciar la descarga CSV. Intenta de nuevo.');
    }
  };

  const printPdf = () => {
    setExportError('');
    setExportNotice('');
    const printWindow = window.open('', '_blank', 'width=900,height=700');
    if (!printWindow) {
      setExportError('El navegador bloqueó la ventana de impresión. Permite ventanas emergentes para imprimir o guardar como PDF.');
      return;
    }
    printWindow.document.open();
    printWindow.document.write(buildSalesHistoryPrintHtml(filteredSales, exportMetadata));
    printWindow.document.close();
    printWindow.focus();
    printWindow.print();
  };

  return (
    <div className="sales-history-container">
      <div className="sales-history-topbar">
        <div className="history-heading">
          <h3 className="subtitle">Historial de ventas</h3>
          <p className="history-result-summary" aria-live="polite">
            {isLoading
              ? `Cargando página ${pageNumber}…`
              : `${filteredSales.length} de ${mainSales.length} registros cargados visibles en página ${pageNumber}`}
            {!isLoading && normalizedTotalCount !== null && ` · ${normalizedTotalCount} disponibles en la consulta`}
            {!isLoading && normalizedTotalCount === null && (hasMore ? ' · Hay más páginas' : ' · Total disponible no informado')}
          </p>
          {businessTimezone && <small className="text-muted">Fechas y horas en la zona del negocio: {businessTimezone}.</small>}
        </div>
        <div className="history-export-actions">
          <button type="button" className="history-secondary-btn" onClick={exportCsv} disabled={isLoading || filteredSales.length === 0}>
            CSV · página
          </button>
          <button type="button" className="history-secondary-btn" onClick={printPdf} disabled={isLoading || filteredSales.length === 0}>
            Imprimir · página
          </button>
        </div>
      </div>

      <p className="history-export-note">
        {isLoading
          ? 'Las exportaciones estarán disponibles al terminar la carga.'
          : `CSV e impresión incluirán solo ${filteredSales.length} venta(s) filtradas de las ${mainSales.length} cargadas en esta página.`}
      </p>
      {exportNotice && <div className="ui-alert ui-alert--success sales-history-notice" role="status">{exportNotice}</div>}

      <div className="history-meta" aria-label="Alcance de la consulta">
        <span>Origen: {sourceLabel}</span>
        <span>Alcance: {scopeLabel}</span>
        <span>Período: {periodLabel}</span>
      </div>

      {sourceWarnings.length > 0 && (
        <div className="ui-alert ui-alert--warning empty-message sales-history-warning">
          {sourceWarnings[0]}
        </div>
      )}

      {error && <div className="ui-alert ui-alert--warning sales-history-warning" role="alert">{error}</div>}
      {exportError && <div className="ui-alert ui-alert--warning sales-history-warning" role="alert">{exportError}</div>}

      <div className="history-primary-filters">
        <input
          type="search"
          value={filters.query}
          onChange={(event) => updateFilter('query', event.target.value)}
          aria-label="Buscar ventas"
          placeholder="Buscar folio, cliente o importe"
        />
        <select
          value={filters.paymentStatus}
          aria-label="Filtrar por estado de pago"
          onChange={(event) => updateFilter('paymentStatus', event.target.value)}
        >
          <option value="all">Todos los pagos</option>
          <option value="paid">Pagadas</option>
          <option value="credit">Fiadas</option>
          <option value="mixed_credit">Pago mixto con crédito</option>
          <option value="partial">Parcialmente pagadas</option>
          <option value="cancelled">Canceladas</option>
          <option value="unknown">Estado desconocido</option>
        </select>
        {isPharmacyBusiness && (
          <select
            value={activeLaboratoryId || 'all'}
            aria-label="Filtrar por laboratorio histórico"
            onChange={(event) => onLaboratoryChange?.(event.target.value === 'all' ? '' : event.target.value)}
          >
            <option value="all">Todos los laboratorios</option>
            {laboratories.map((laboratory) => (
              <option key={laboratory.id} value={laboratory.id}>
                {laboratory.name}{laboratory.isActive === false || laboratory.deletedAt ? ' · Inactivo' : ''}
              </option>
            ))}
            <option value="__unknown__">Sin identidad histórica verificable</option>
          </select>
        )}
        <button
          type="button"
          className="history-secondary-btn history-filter-toggle"
          aria-expanded={showAdvancedFilters}
          aria-controls="history-advanced-filters"
          onClick={() => setShowAdvancedFilters((value) => !value)}
        >
          <SlidersHorizontal size={16} aria-hidden="true" />
          {showAdvancedFilters ? 'Ocultar filtros' : 'Más filtros'}
        </button>
      </div>
      {showAdvancedFilters && (
        <div className="history-filters" id="history-advanced-filters">
          <label>
            <span>Desde</span>
            <input
              type="date"
              value={filters.dateFrom}
              onChange={(event) => updateFilter('dateFrom', event.target.value)}
              aria-label="Fecha inicial"
            />
          </label>
          <label>
            <span>Hasta</span>
            <input
              type="date"
              value={filters.dateTo}
              onChange={(event) => updateFilter('dateTo', event.target.value)}
              aria-label="Fecha final"
            />
          </label>
          <label>
            <span>Método de pago</span>
            <select value={filters.paymentMethod} onChange={(event) => updateFilter('paymentMethod', event.target.value)}>
              <option value="all">Todos los métodos</option>
              {paymentMethods.map((method) => (
                <option key={method} value={method}>{method}</option>
              ))}
            </select>
          </label>
          <label>
            <span>Estado de venta</span>
            <select value={filters.status} onChange={(event) => updateFilter('status', event.target.value)}>
              <option value="all">Todos los estados</option>
              <option value="completed">Completadas</option>
              <option value="closed">Cerradas</option>
              <option value="cancelled">Canceladas</option>
              <option value="open">Abiertas</option>
            </select>
          </label>
          <label>
            <span>Tipo de venta</span>
            <select value={filters.split} onChange={(event) => updateFilter('split', event.target.value)}>
              <option value="all">Todas</option>
              <option value="split">Divididas</option>
              <option value="regular">Sin dividir</option>
            </select>
          </label>
        </div>
      )}

      {activeFilters.length > 0 && (
        <button type="button" className="history-secondary-btn" onClick={() => {
          setFilters(() => DEFAULT_FILTERS);
          if (isPharmacyBusiness) onLaboratoryChange?.('');
        }}>
          Limpiar filtros
        </button>
      )}
      <p className="history-filter-summary">
        <strong>{isPharmacyBusiness ? 'Filtros aplicados:' : 'Filtros locales:'}</strong> {activeFilters.length ? activeFilters.join(' · ') : isPharmacyBusiness ? 'Sin filtros' : 'Sin filtros locales'}
        {' '}<span>{isPharmacyBusiness
          ? '(el laboratorio se aplica antes de paginar; los demás filtros se aplican a los registros de esta página)'
          : '(aplican solo a los registros cargados de esta página)'}</span>
      </p>

      {isLoading && mainSales.length === 0 ? (
        <div className="empty-message" role="status">Cargando historial de ventas…</div>
      ) : error && mainSales.length === 0 ? (
        <div className="empty-message">No se pudo mostrar el historial.</div>
      ) : filteredSales.length === 0 ? (
        <div className="empty-message">No hay ventas que coincidan en esta página.</div>
      ) : (
        <div className="sales-history-list">
          {filteredSales.map((sale, saleIndex) => {
            const isSplitParent = isSplitParentSale(sale);
            const isCancelled = getSaleStatus(sale) === 'cancelled';
            const canOpenHistoricalReceipt = canOpenHistoricalReceiptForSale(sale, effectiveIsCloudFinal);
            const expandedData = expandedSplits[sale.id];
            const cancellationSummary = buildCancellationSummary(sale);
            const actionState = getCloudActionState(sale, effectiveIsCloudFinal);
            const badges = buildCloudBadges(sale, effectiveIsCloudFinal);
            const items = getItems(sale);
            const technicalSaleReference = getSaleTechnicalReference(sale);
            const itemsCount = Number(sale.itemsCount || sale.items_count || items.length || 0);
            const itemsQuantity = Number(sale.itemsQuantity || sale.items_quantity || 0);
            const initialAmounts = getSaleInitialFinancialAmounts(sale);
            const paymentStatusLabel = getSalePaymentStatusLabel(sale);
            const ecommerce = isEcommerceSale(sale);
            const financialFolio = sale.folio || sale.cloudFolio || sale.cloud_folio
              || sale.localFolio || sale.local_folio || null;
            const operationalFolio = getSaleOperationalFolio(sale);
            const renderSaleItem = (item, index) => {
              const costMissing = isCostMissing(item.cost);
              const fallbackKey = isPharmacyBusiness
                ? `${item.name}-${item.quantity}-${index}`
                : `${item.name}-${item.quantity}`;
              return (
                <li key={item.lineId || item.cartLineId || item.id || fallbackKey} className="sales-history-item-row">
                  <span className={isSplitParent ? 'text-muted-strike' : ''}>
                    {item.quantity}x {item.name}
                  </span>

                  {getItemRecordedAmount(item) !== '' && (
                    <span> · Importe {formatCurrencyMXN(getItemRecordedAmount(item))}</span>
                  )}
                  {Number(item.discount_amount ?? item.discountAmount) > 0 && (
                    <span> · Descuento {formatCurrencyMXN(item.discount_amount ?? item.discountAmount)}</span>
                  )}
                  {item.requiresPrescription && (
                    <span className="prescription-tag">(Controlado)</span>
                  )}

                  {costMissing && !isSplitParent && !effectiveIsCloudFinal && (
                    <span className="warning-cost-tag" title="Vendido sin costo de compra registrado.">
                      Sin Costo
                    </span>
                  )}
                </li>
              );
            };

            return (
              <div key={getSaleKey(sale, saleIndex)} className={`sale-card-wrapper ${isSplitParent ? 'split-parent-card' : ''}`}>
                <details className="sale-item">
                  <summary className="sale-header">
                    <div className="sale-date">
                      <span className="sale-reference">
                        <span className="sale-folio-tag">
                          {getSaleDisplayReference(sale) || sale.id?.substring?.(0, 6) || '---'}
                        </span>
                        {ecommerce && <span className="sale-reference-secondary">{getSaleSecondaryReference(sale)}</span>}
                      </span>
                      {ecommerce && <span className="ui-badge ui-badge--info ui-badge--sm">Ecommerce</span>}
                      {formatDateForDisplay(getSaleTimestamp(sale), businessTimezone)}
                      {isSplitParent && (
                        <span className="split-badge">Cuentas Separadas</span>
                      )}
                      {isCancelled && (
                        <span className="cancelled-sale-badge">Cancelada</span>
                      )}
                    </div>
                    <div className={`sale-total ${isSplitParent ? 'split-total' : ''}`}>
                      <span className="sale-total-label">Total comercial</span>
                      {formatCurrencyMXN(sale.total, 'Importe no disponible')}
                    </div>
                    <ChevronDown className="sale-summary-chevron" size={19} aria-hidden="true" />
                  </summary>

                  <div className="sale-item-info">
                    {badges.length > 0 && (
                      <div className="sales-history-effect-badges">
                        {badges.map((badge) => (
                          <span key={`${getSaleKey(sale, saleIndex)}-${badge.label}`} className={`ui-badge ui-badge--sm ${getUiBadgeTone(badge.tone)}`}>{badge.label}</span>
                        ))}
                      </div>
                    )}
                    {items.length === 0 ? (
                      <p className="text-muted sales-history-item-note">
                        {itemsCount || itemsQuantity
                          ? `${itemsCount || 0} partida(s), ${itemsQuantity || 0} unidad(es)`
                          : 'Sin detalle de productos'}
                      </p>
                    ) : (
                      isPharmacyBusiness ? groupSaleItemsByLaboratory(items).map((group) => (
                          <section className="sales-history-laboratory-group" key={group.key}>
                            <h4>{group.label}</h4>
                            <ul>
                              {group.items.map(({ item, index }) => renderSaleItem(item, index))}
                            </ul>
                          </section>
                      )) : (
                        <ul>
                          {items.map(renderSaleItem)}
                        </ul>
                      )
                    )}

                    {(technicalSaleReference || financialFolio || operationalFolio
                      || items.some((item) => getItemTechnicalReference(item) || getItemRecordedAmount(item) !== '')) && (
                      <details className="sales-history-reconciliation-details">
                        <summary>Referencias para conciliación</summary>
                        <div className="sales-history-reconciliation-body">
                          {ecommerce && financialFolio && <p>Folio financiero original: <code>{financialFolio}</code></p>}
                          {operationalFolio && <p>Folio operativo POS: <code>{operationalFolio}</code></p>}
                          {technicalSaleReference && (
                            <p>Operación/venta: <code>{technicalSaleReference}</code></p>
                          )}
                          {items.map((item, index) => {
                            const lineReference = getItemTechnicalReference(item);
                            const recordedAmount = getItemRecordedAmount(item);
                            if (!lineReference && recordedAmount === '') return null;
                            return (
                              <p key={`${lineReference || 'partida'}-${index}`}>
                                {lineReference && <>Partida <code>{lineReference}</code></>}
                                {lineReference && recordedAmount !== '' && ' · '}
                                {recordedAmount !== '' && <>Importe registrado: {formatCurrencyMXN(recordedAmount)}</>}
                              </p>
                            );
                          })}
                        </div>
                      </details>
                    )}

                    {Array.isArray(sale.payments) && sale.payments.length > 0 && (
                      <ul aria-label="Pagos registrados">
                        {sale.payments.map((payment, index) => {
                          const received = payment.received_amount ?? payment.receivedAmount;
                          const change = payment.change_amount ?? payment.changeAmount;
                          return (
                            <li key={payment.id || index}>
                              {getPaymentLabel({ paymentMethod: payment.method ?? payment.paymentMethod }) || 'Medio sin especificar'}
                              {payment.amount !== null && payment.amount !== undefined && <> · Aplicado {formatCurrencyMXN(payment.amount)}</>}
                              {received !== null && received !== undefined && <> · Recibido {formatCurrencyMXN(received)}</>}
                              {change !== null && change !== undefined && <> · Cambio {formatCurrencyMXN(change)}</>}
                            </li>
                          );
                        })}
                      </ul>
                    )}

                    <div className="card-mini-stats sales-history-mini-stats sales-history-mini-stats--nested">
                      {getCustomerLabel(sale) && <span className="ui-badge ui-badge--neutral mini-stat-pill">Cliente: {getCustomerLabel(sale)}</span>}
                      {getPaymentLabel(sale) && <span className="ui-badge ui-badge--neutral mini-stat-pill">Método: {getPaymentLabel(sale)}</span>}
                      <span className="ui-badge ui-badge--info mini-stat-pill">Estado de pago: {paymentStatusLabel}</span>
                      {initialAmounts.paidInitially !== null && initialAmounts.paidInitially > 0 && (
                        <span className="ui-badge ui-badge--success mini-stat-pill">Pagado inicialmente: {formatCurrencyMXN(initialAmounts.paidInitially)}</span>
                      )}
                      {initialAmounts.initialCredit !== null && initialAmounts.initialCredit > 0 && (
                        <span className="ui-badge ui-badge--warning mini-stat-pill">Crédito inicial (histórico): {formatCurrencyMXN(initialAmounts.initialCredit)}</span>
                      )}
                      {sale.actorName && <span className="ui-badge ui-badge--neutral mini-stat-pill">Actor: {sale.actorName}</span>}
                    </div>
                  </div>

                  {cancellationSummary && (
                    <div className="cancellation-audit">
                      <strong>Bitacora de cancelacion</strong>
                      <span>Usuario: {cancellationSummary.cancelledBy}</span>
                      <span>Motivo: {cancellationSummary.cancelReason}</span>
                      <span>{cancellationSummary.inventoryText}</span>
                      <span>{cancellationSummary.wasteText}</span>
                      <span>{cancellationSummary.dispositionText}</span>
                    </div>
                  )}

                  <div className="sale-actions">
                    {canOpenHistoricalReceipt && (
                      <button
                        type="button"
                        className="history-secondary-btn"
                        disabled={isLoading}
                        onClick={() => setReceiptSale(sale)}
                      >
                        Ver comprobante
                      </button>
                    )}

                    {isSplitParent && !effectiveIsCloudFinal && (
                      <button
                        type="button"
                        className="toggle-split-btn"
                        onClick={() => toggleSplitView(sale)}
                      >
                        {expandedData ? 'Ocultar Desglose' : `Ver ${sale.splitChildIds?.length || 0} Pagos`}
                      </button>
                    )}

                    {canManageRefunds && (
                      <button
                        type="button"
                        className="delete-order-btn"
                        title={actionState.title}
                        disabled={actionState.disabled}
                        onClick={() => {
                          if (actionState.action === 'archive') onArchiveSale?.(sale);
                          if (['cancel', 'recover'].includes(actionState.action)) onDeleteSale?.(sale);
                        }}
                      >
                        {actionState.label}
                      </button>
                    )}
                  </div>

                  {expandedData && (
                    <div className="split-children-accordion">
                      {expandedData.loading ? (
                        <div className="split-loading">Cargando pagos...</div>
                      ) : expandedData.error ? (
                        <div className="split-error">{expandedData.error}</div>
                      ) : (
                        expandedData.children.map((child) => (
                          <div key={child.id} className="split-child-card">
                            <div className="split-child-header">
                              <span className="split-child-label">{child.splitLabel || 'Pago Dividido'}</span>
                              <span className="split-child-status">{String(child.status || '').toUpperCase()}</span>
                              <strong className="split-child-total">${(Number(child.total) || 0).toFixed(2)}</strong>
                            </div>
                            <div className="split-child-items">
                              {(child.items || []).map((ci) => (
                                <div key={ci.lineId || ci.cartLineId || ci.id} className="child-item-row">
                                  {ci.quantity}x {ci.name}
                                </div>
                              ))}
                            </div>
                            {canOpenHistoricalReceiptForSale(child) && (
                              <button
                                type="button"
                                className="history-secondary-btn"
                                disabled={isLoading}
                                onClick={() => setReceiptSale(child)}
                              >
                                Ver comprobante
                              </button>
                            )}
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </details>
              </div>
            );
          })}
        </div>
      )}

      <div className="history-pagination">
        <button type="button" className="history-secondary-btn" onClick={onPrev} disabled={isLoading || currentPageIndex === 0}>
          Anterior
        </button>
        <span>Página {currentPageIndex + 1}{normalizedTotalCount !== null ? ` · ${normalizedTotalCount} disponibles` : ''}</span>
        <button type="button" className="history-secondary-btn" onClick={onNext} disabled={isLoading || !hasMore}>
          Siguiente
        </button>
      </div>

      <HistoricalSaleReceiptDialog
        isOpen={Boolean(receiptSale)}
        selectedSale={receiptSale}
        source={effectiveSource}
        contextKey={salesHistoryContextKey}
        isSelectionCurrent={receiptSelectionIsCurrent}
        onClose={() => setReceiptSale(null)}
        {...(historicalReceiptService ? { service: historicalReceiptService } : {})}
      />
    </div>
  );
}
