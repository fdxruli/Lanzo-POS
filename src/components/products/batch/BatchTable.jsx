import {
  Archive, Edit2, Plus, RefreshCw
} from 'lucide-react';
import { getAvailableStock, getCommittedStock } from '../../../services/db/utils';
import { getBatchManagerStatus } from '../../../services/products/batchManagerQueries';
import { isCommercialVariantProduct } from '../../../services/products/commercialVariants';
import { getBatchExpiryValue, getFefoExpiryBadge, isBatchExpiredForSale } from '../../../services/products/fefoUtils';
import { extractCalendarDate, getBatchExpiryStatus } from '../../../utils/dateUtils';
import { getPharmacyClassification } from '../../../utils/pharmacyClassification';
import { getBatchStockInputProps } from './utils/batchStockInput';
import { resolveBatchRubroGroup } from './utils/resolveBatchRubroGroup';

const formatDate = (value) => {
  if (!value) return 'Fecha no registrada';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Fecha no válida' : date.toLocaleDateString('es-MX');
};

export const formatBatchCalendarDate = (value, fallback = 'Fecha no registrada') => {
  const calendarDate = extractCalendarDate(value);
  if (!calendarDate) return fallback;
  const parsedDate = new Date(`${calendarDate}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(calendarDate)
    || Number.isNaN(parsedDate.getTime())
    || parsedDate.toISOString().slice(0, 10) !== calendarDate) return fallback;
  const [year, month, day] = calendarDate.split('-');
  return `${day}/${month}/${year}`;
};

const getExpiryPresentation = (batch, product, pharmacyMedicine) => {
  const expiryDate = getBatchExpiryValue(batch);
  const status = getBatchExpiryStatus({ expiryDate });

  if (status === 'missing') {
    return { date: 'Fecha no registrada', label: 'Fecha no registrada', tone: 'unknown' };
  }
  if (status === 'invalid') {
    return { date: 'Fecha no válida', label: 'Fecha no válida', tone: 'unknown' };
  }

  const calendarDate = formatBatchCalendarDate(expiryDate, 'Fecha no válida');
  if (calendarDate === 'Fecha no válida') {
    return { date: calendarDate, label: calendarDate, tone: 'unknown' };
  }

  if (status === 'expired') {
    return {
      date: calendarDate,
      label: pharmacyMedicine && isBatchExpiredForSale(batch, product)
        ? 'Vencido · no disponible para venta'
        : 'Vencido',
      tone: 'expired'
    };
  }

  const badge = getFefoExpiryBadge({ expiryDate });
  if (badge?.tone === 'warning') {
    return {
      date: calendarDate,
      label: `Próximo a vencer · ${badge.label}`,
      tone: 'warning'
    };
  }

  return {
    date: calendarDate,
    label: 'Vigente',
    tone: 'current'
  };
};

const formatMoney = (amount) => {
  if (amount === null || amount === undefined || amount === '') return 'Sin dato';
  const numeric = Number(amount);
  if (!Number.isFinite(numeric)) return 'Sin dato';
  return numeric.toLocaleString('es-MX', { style: 'currency', currency: 'MXN' });
};

export function getDisplayedBatchSalePrice(product = {}, batch = {}) {
  const isVariant = isCommercialVariantProduct({ ...product, activeBatches: [batch] });
  const price = isVariant ? batch.price : product.price;
  return price === null || price === undefined || price === '' ? null : Number(price);
}

export default function BatchTable({
  product,
  features,
  productBatches,
  totalStock,
  totalAvailableStock = 0,
  totalCommittedStock = 0,
  inventoryValue,
  hasBatchSummary = true,
  batchLoadError = null,
  isBatchSnapshotStale = false,
  isLoadingBatches,
  isLoadingInitial,
  isLoadingNextPage,
  isRefreshing,
  isArchiving = false,
  archivingBatchId = null,
  loadedCount,
  totalCount,
  pendingVerificationRecords = 0,
  activeCount = 0,
  archivedCount = 0,
  hasMore,
  onRefresh,
  onLoadMore,
  onOpenNew,
  onEditBatch,
  onDeleteBatch
}) {
  const pharmacy = getPharmacyClassification(product);
  const pharmacyMedicine = pharmacy.recorded && pharmacy.kind === 'medicine';
  const stockUnit = getBatchStockInputProps(product, resolveBatchRubroGroup(product), features).unit;
  const showExpiry = Boolean(features.hasLots || features.hasExpiry || pharmacyMedicine);
  const isCommercialVariant = isCommercialVariantProduct({
    ...product,
    activeBatches: product?.activeBatches?.length ? product.activeBatches : productBatches
  });
  const showVariants = Boolean(features.hasVariants || isCommercialVariant);
  const hasRecipe = Array.isArray(product?.recipe) && product.recipe.length > 0;
  const newActionLabel = pharmacyMedicine
    ? 'Registrar identidad del lote'
    : hasRecipe ? 'Registrar producción' : 'Nuevo ingreso';
  const summaryReady = hasBatchSummary !== false;
  const batchManaged = product?.batchManagement?.enabled === true;
  const hasLotRecords = Number(totalCount) > 0;
  const productStock = Number(product?.stock);
  const hasProductStock = product?.stock !== null && product?.stock !== undefined
    && Number.isFinite(productStock);
  const lotStockDifference = summaryReady && batchManaged && hasLotRecords && hasProductStock
    && Math.abs(productStock - Number(totalStock)) > 0.0001;

  return (
    <div className="batch-details-container">
      {summaryReady && hasLotRecords && (
        <>
          <dl className="batch-stats-grid" aria-label="Resumen de existencias registradas en lotes">
            <div className="batch-stat-card">
              <dt>Existencias físicas en lotes activos</dt>
              <dd>{totalStock}{stockUnit ? ` ${stockUnit}` : ''}</dd>
            </div>
            <div className="batch-stat-card">
              <dt>Disponibles en lotes activos</dt>
              <dd>{totalAvailableStock}{stockUnit ? ` ${stockUnit}` : ''}</dd>
            </div>
            <div className="batch-stat-card">
              <dt>Comprometidas en lotes activos</dt>
              <dd>{totalCommittedStock}{stockUnit ? ` ${stockUnit}` : ''}</dd>
            </div>
            <div className="batch-stat-card">
              <dt>Valor de lotes activos</dt>
              <dd>{formatMoney(inventoryValue)}</dd>
            </div>
            <div className="batch-stat-card">
              <dt>Registros de lotes cargados</dt>
              <dd>{loadedCount} de {totalCount}</dd>
            </div>
            <div className="batch-stat-card">
              <dt>Lotes activos / archivados</dt>
              <dd>{activeCount} / {archivedCount}</dd>
            </div>
          </dl>
          <p className="batch-summary-scope">
            Resumen de lotes activos registrados en este dispositivo; no representa por sí solo el inventario completo del producto.
            {pharmacyMedicine && ' La disponibilidad aritmética no habilita la venta de medicamentos vencidos.'}
          </p>
        </>
      )}
      {summaryReady && !hasLotRecords && (
        <p className="batch-summary-scope" role="status">
          {batchManaged
            ? 'El control por lotes está habilitado, pero no hay lotes registrados. Las existencias del producto requieren verificación; no se presentan como agotadas.'
            : 'Este producto no requiere control de lotes y no tiene lotes registrados. Consulta las existencias del producto en Productos.'}
        </p>
      )}
      {summaryReady && pendingVerificationRecords > 0 && (
        <p className="batch-summary-scope" role="status">
          {pendingVerificationRecords} lote(s) tienen sincronización o conciliación pendiente; confirma esa proyección antes de interpretar sus existencias.
        </p>
      )}
      {lotStockDifference && (
        <p className="batch-summary-scope" role="status">
          El stock del producto ({productStock}) no coincide con las existencias físicas de lotes activos ({Number(totalStock)}). La diferencia requiere revisión; no se atribuye a pérdida ni a un ajuste.
        </p>
      )}

      <div className="batch-controls">
        <div>
          <h4 className="batch-table-title">Detalle de lotes y variantes</h4>
          <p className="batch-table-hint">
            {pharmacyMedicine
              ? 'Conserva la identidad del lote; las entradas de medicamentos se registran en Recepción de medicamento.'
              : hasRecipe
                ? 'Registra producción según la receta y conserva la ubicación y trazabilidad de cada lote.'
                : 'Consulta existencias, caducidad, precios y acciones de cada registro.'}
          </p>
        </div>
        <div className="batch-action-buttons">
          <button
            type="button"
            className="ui-button ui-button--secondary batch-control-button"
            onClick={onRefresh}
            disabled={isLoadingInitial || isRefreshing}
            aria-label="Actualizar lotes"
            aria-busy={isLoadingInitial || isRefreshing}
            title="Volver a consultar los lotes guardados"
          >
            <RefreshCw size={16} className={(isLoadingInitial || isRefreshing) ? 'icon-spin' : ''} aria-hidden="true" />
            <span>{(isLoadingInitial || isRefreshing) ? 'Actualizando...' : 'Actualizar'}</span>
          </button>
          <button
            type="button"
            className="ui-button ui-button--primary batch-control-button"
            onClick={onOpenNew}
            disabled={!summaryReady || isLoadingInitial || isArchiving || batchLoadError === 'refresh' || isBatchSnapshotStale}
            title={isBatchSnapshotStale || batchLoadError === 'refresh' ? 'Actualiza la consulta antes de registrar otro lote' : undefined}
          >
            <Plus size={17} aria-hidden="true" />
            <span>{newActionLabel}</span>
          </button>
        </div>
      </div>

      {isLoadingInitial && !summaryReady && (
        <p role="status" className="batch-state-message">Consultando el resumen y los registros de este producto…</p>
      )}

      {batchLoadError === 'initial' && !summaryReady && !isLoadingInitial && (
        <div className="batch-query-error" role="alert">
          <div>
            <strong>No se pudo consultar el historial de lotes</strong>
            <p>Actualiza la consulta antes de registrar otro lote. Los totales no están disponibles.</p>
          </div>
          <button type="button" className="ui-button ui-button--secondary ui-button--sm" onClick={onRefresh}>
            Reintentar
          </button>
        </div>
      )}

      {batchLoadError === 'refresh' && summaryReady && (
        <div className="batch-query-error" role="alert">
          <div>
            <strong>No se pudo actualizar el historial</strong>
            <p>Se conserva la última consulta disponible; sus datos pueden estar desactualizados. Edición, archivo y nuevos registros se habilitarán después de una consulta exitosa.</p>
          </div>
          <button type="button" className="ui-button ui-button--secondary ui-button--sm" onClick={onRefresh}>
            Reintentar
          </button>
        </div>
      )}

      {isBatchSnapshotStale && batchLoadError !== 'refresh' && (
        <p role="status" className="batch-state-message">
          La lista puede estar desactualizada. Edición, archivo y nuevos registros se habilitarán después de una consulta exitosa.
        </p>
      )}

      {batchLoadError === 'next' && (
        <div className="batch-query-error" role="alert">
          <div>
            <strong>No se pudieron cargar más registros</strong>
            <p>La lista y el resumen anteriores se mantienen.</p>
          </div>
          <button type="button" className="ui-button ui-button--secondary ui-button--sm" onClick={onLoadMore}>
            Reintentar carga
          </button>
        </div>
      )}

      {summaryReady && !isLoadingInitial && productBatches.length === 0 && (
        <div className="batch-detail-empty">
          <strong>Sin lotes registrados</strong>
          <p>{pharmacyMedicine
            ? 'Registra la identidad del lote. Las existencias se documentan desde Recepción de medicamento.'
            : hasRecipe
              ? 'Registra una producción para comenzar a controlar los lotes de este producto.'
              : 'Registra el primer lote para comenzar a controlar su inventario.'}</p>
        </div>
      )}

      {productBatches.length > 0 && (
        <div className="batch-entry-list" role="list" aria-label="Lotes registrados">
          {productBatches.map((batch) => {
            const archived = getBatchManagerStatus(batch) === 'archived';
            const empty = Number(batch.stock || 0) === 0;
            const available = getAvailableStock(batch);
            const committed = getCommittedStock(batch);
            const manufacturerLot = String(batch.manufacturerBatchId || '').trim();
            const variantIdentity = [batch.attributes?.talla, batch.attributes?.color].filter(Boolean).join(' · ');
            const primaryLabel = showVariants
              ? variantIdentity || 'Variante sin atributos'
              : manufacturerLot ? `Lote fabricante ${manufacturerLot}` : `Ingreso del ${formatDate(batch.createdAt)}`;
            const supplier = typeof batch.supplier === 'string'
              ? batch.supplier
              : (batch.supplierName || '');
            const expiry = showExpiry ? getExpiryPresentation(batch, product, pharmacyMedicine) : null;
            const archiving = isArchiving && String(batch.id) === String(archivingBatchId);
            const writeActionsDisabled = archived || isArchiving || isBatchSnapshotStale;
            const operationalStatus = archived ? 'Archivado' : empty ? 'Sin existencias' : 'Activo';

            return (
              <article
                key={batch.id}
                role="listitem"
                className={`batch-entry${archived ? ' batch-entry--archived' : ''}`}
              >
                <div className="batch-entry-header">
                  <div className="batch-entry-identity">
                    <strong>{primaryLabel}</strong>
                    {manufacturerLot && showVariants && <span className="batch-entry-reference">Lote fabricante {manufacturerLot}</span>}
                    {batch.sku && <span className="batch-entry-reference">SKU {batch.sku}</span>}
                  </div>
                  <div className="batch-entry-badges">
                    <span className={`batch-entry-status ${archived ? 'is-archived' : empty ? 'is-empty' : 'is-active'}`}>
                      {operationalStatus}
                    </span>
                    {expiry && (
                      <span
                        className={`batch-expiry-status is-${expiry.tone}`}
                        aria-label={`Estado de caducidad: ${expiry.label}`}
                      >
                        {expiry.label}
                      </span>
                    )}
                  </div>
                </div>

                <div className="batch-entry-body">
                  <dl className="batch-entry-stock" aria-label="Existencias del registro">
                    <div><dt>Físicas{stockUnit ? ` (${stockUnit})` : ''}</dt><dd>{batch.stock ?? 0}</dd></div>
                    <div><dt>Disponibles{stockUnit ? ` (${stockUnit})` : ''}</dt><dd>{available}</dd></div>
                    {committed > 0 && <div><dt>Comprometidas{stockUnit ? ` (${stockUnit})` : ''}</dt><dd>{committed}</dd></div>}
                  </dl>
                  <dl className="batch-entry-meta">
                    {expiry && (
                      <div><dt>Caducidad</dt><dd>{expiry.date}</dd></div>
                    )}
                    <div>
                      <dt>{isCommercialVariant ? 'Precio de variante' : 'Precio del producto'}</dt>
                      <dd>{formatMoney(getDisplayedBatchSalePrice(product, batch))}</dd>
                    </div>
                    <div>
                      <dt>{isCommercialVariant ? 'Costo unitario' : 'Costo del lote'}</dt>
                      <dd>{formatMoney(batch.cost)}</dd>
                    </div>
                    {supplier && <div><dt>Proveedor</dt><dd>{supplier}</dd></div>}
                    {batch.location && <div><dt>Ubicación</dt><dd>{batch.location}</dd></div>}
                  </dl>
                </div>

                <div className="batch-entry-actions">
                  <button
                    type="button"
                    className="ui-button ui-button--ghost ui-button--sm"
                    onClick={() => onEditBatch(batch)}
                    disabled={writeActionsDisabled}
                    aria-label={`Editar ${primaryLabel}`}
                    title={archived ? 'No se puede editar un lote archivado' : isBatchSnapshotStale ? 'Actualiza los datos antes de editar' : isArchiving ? 'Espera a que termine el archivo actual' : 'Editar información'}
                  >
                    <Edit2 size={15} aria-hidden="true" /> Editar
                  </button>
                  <button
                    type="button"
                    className="ui-button ui-button--ghost ui-button--sm batch-entry-archive"
                    onClick={() => onDeleteBatch(batch)}
                    disabled={writeActionsDisabled}
                    aria-busy={archiving}
                    aria-label={`Archivar ${primaryLabel}`}
                    title={archived ? 'Este lote ya está archivado' : isBatchSnapshotStale ? 'Actualiza los datos antes de archivar' : isArchiving ? 'Espera a que termine el archivo actual' : 'Archivar'}
                  >
                    <Archive size={15} aria-hidden="true" /> {archiving ? 'Archivando…' : 'Archivar'}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {hasMore && summaryReady && (
        <div className="batch-load-more-container">
          <button
            type="button"
            className="ui-button ui-button--secondary batch-load-more"
            onClick={onLoadMore}
            disabled={isLoadingBatches}
            aria-busy={isLoadingNextPage}
          >
            <RefreshCw size={16} className={isLoadingNextPage ? 'icon-spin' : ''} aria-hidden="true" />
            {isLoadingNextPage ? 'Cargando lotes...' : 'Cargar más lotes'}
          </button>
        </div>
      )}
    </div>
  );
}
