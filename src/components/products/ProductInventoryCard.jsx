import { Fragment, useState } from 'react';
import LazyImage from '../common/LazyImage';
import ProductCloudSyncIndicators from './ProductCloudSyncIndicators';
import { canAddInventoryEntry } from '../../services/inventory/inventoryEntryEligibility';

const formatPrice = (value) => {
  if (value === null || value === undefined || value === '' || !Number.isFinite(Number(value))) return 'Sin dato';
  return `$${Number(value).toFixed(2)}`;
};

const ProductDetails = ({ rows }) => {
  if (!rows?.length) return null;

  return (
    <dl className="product-context-details" aria-label="Información del producto">
      {rows.map(({ label, value }) => (
        <div className="product-context-detail" key={`${label}:${value}`}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
};

export default function ProductInventoryCard({
  product,
  categoryName,
  isActive,
  isTracked,
  stockState,
  availableStock,
  physicalStock,
  committedStock,
  margin,
  isMedicine,
  presentation,
  detailRows,
  alerts = [],
  canManageProducts,
  canManageInventory,
  canDeleteProducts,
  canEditInactive,
  canWaste,
  showRecovery,
  reviewOnly,
  historicalCostReview,
  onEdit,
  onDelete,
  onToggleStatus,
  onManageBatches,
  onOpenWaste,
  onOpenInventoryEntry,
  onOpenRecovery
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const canReceive = isTracked && canManageInventory && canAddInventoryEntry(product);
  const hasVariants = presentation.rubro === 'apparel'
    && presentation.canDisplayVariants
    && (product.hasVariants === true || product.has_variants === true
      || Number(presentation.variantRecordCount) > 0 || Number(presentation.variantCount) > 0);
  const canManageVariants = hasVariants && canManageInventory && typeof onManageBatches === 'function';
  const primaryKind = isMedicine && canReceive
    ? 'medicine-receipt'
    : canManageVariants
      ? 'variants'
      : canReceive
        ? 'inventory-entry'
        : canManageProducts
          ? 'edit'
          : null;
  const editDisabled = !isActive && !canEditInactive;
  const canEdit = canManageProducts && typeof onEdit === 'function';
  const canToggle = canManageProducts && typeof onToggleStatus === 'function';
  const canDelete = canDeleteProducts && typeof onDelete === 'function';
  const canOpenBatches = isTracked && canManageInventory && typeof onManageBatches === 'function';
  const canOpenRecovery = showRecovery && canManageProducts && isActive;
  const canShowMenu = !reviewOnly && (canToggle || canDelete);
  const productImageSource = product.imageUrl || product.image_url || product.image;

  const closeMenu = (details, restoreFocus = true) => {
    if (!details) return;
    details.open = false;
    if (restoreFocus) details.querySelector('summary')?.focus();
  };

  const runMenuAction = (event, callback) => {
    closeMenu(event.currentTarget.closest('details'));
    callback();
  };

  const handleMenuKeyDown = (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    closeMenu(event.currentTarget);
  };

  const renderAction = (kind, primary = false) => {
    if (!kind) return null;
    const buttonClass = `ui-button ui-button--${primary ? 'primary' : 'secondary'} ui-button--sm product-card-action${primary ? ' product-card-action--primary' : ''}`;

    if (kind === 'medicine-receipt' || kind === 'inventory-entry') {
      const medicine = kind === 'medicine-receipt';
      return (
        <button
          type="button"
          className={buttonClass}
          onClick={() => onOpenInventoryEntry(product)}
          title={medicine ? 'Recibir medicamento con proveedor, comprobante y lote' : 'Agregar existencia'}
          disabled={!isActive}
        >
          {medicine ? '＋ Recibir medicamento' : '＋ Agregar existencia'}
        </button>
      );
    }

    if (kind === 'variants') {
      return (
        <button
          type="button"
          className={buttonClass}
          onClick={() => onManageBatches(product.id)}
          title="Consultar variantes, lotes e historial"
          disabled={!isActive}
        >
          Ver variantes
        </button>
      );
    }

    if (kind === 'edit') {
      return (
        <button
          type="button"
          className={buttonClass}
          onClick={() => onEdit(product)}
          title="Editar producto"
          disabled={editDisabled}
        >
          Editar
        </button>
      );
    }

    return null;
  };

  const secondaryKinds = [];
  if (primaryKind !== 'variants' && canOpenBatches) secondaryKinds.push('batches');
  if (primaryKind !== 'inventory-entry' && primaryKind !== 'medicine-receipt' && canReceive) secondaryKinds.push('inventory-entry');
  if (primaryKind !== 'edit' && canEdit) secondaryKinds.push('edit');
  if (canOpenRecovery) secondaryKinds.push('recovery');
  if (canWaste && !reviewOnly) secondaryKinds.push('waste');

  const detailsLabel = presentation.restaurantTypeLabel
    || presentation.rubroConfig?.label
    || 'Producto';
  const statusLabel = isActive ? 'Activo' : 'Inactivo';

  return (
    <article className={`ui-card product-inventory-card${!isActive ? ' product-inventory-card--inactive' : ''}`}>
      <header className="product-card-header">
        <div className="product-card-image" aria-hidden="true">
          <LazyImage
            src={productImageSource}
            alt={product.name || ''}
            placeholderStyle={{ background: 'var(--ui-bg-muted)', color: 'var(--ui-text-muted)', fontWeight: 700 }}
          />
        </div>
        <div className="product-card-identity">
          <div className="product-card-title-row">
            <h4>{product.name || 'Producto sin nombre'}</h4>
            {!reviewOnly && <span className={`product-card-status${isActive ? '' : ' product-card-status--inactive'}`}>{statusLabel}</span>}
          </div>
          <p className="product-card-category">{categoryName}</p>
          {product.sku && presentation.canDisplaySKU && <p className="product-card-sku">SKU: {product.sku}</p>}
          <ProductCloudSyncIndicators product={product} />
        </div>
      </header>

      {alerts.length > 0 && (
        <div className="product-card-alerts" aria-label="Alertas operativas">
          {alerts.map((alert) => (
            <p className={`product-card-alert product-card-alert--${alert.tone}`} role={alert.tone === 'danger' ? 'alert' : 'status'} key={alert.label}>
              {alert.label}
            </p>
          ))}
        </div>
      )}

      <dl className="product-card-metrics" aria-label="Precio, existencia y margen">
        <div className="product-card-metric product-card-metric--price">
          <dt>Precio{presentation.rubro === 'verduleria/fruteria' && presentation.saleUnitLabel ? ` por ${presentation.saleUnitLabel}` : ''}</dt>
          <dd>{formatPrice(product.price)}</dd>
        </div>
        <div className={`product-card-metric${stockState === 'empty' ? ' product-card-metric--danger' : ''}`}>
          <dt>Disponible</dt>
          <dd>{stockState === 'untracked' ? 'Sin seguimiento' : stockState === 'unknown' ? 'Sin dato' : `${availableStock} ${presentation.saleUnitLabel || ''}`.trim()}</dd>
          {stockState === 'available' || stockState === 'empty' || stockState === 'committed' ? (
            <small>Total {physicalStock} · Comprometido {committedStock}</small>
          ) : null}
        </div>
        <div className="product-card-metric">
          <dt>Margen</dt>
          <dd>{margin === null ? 'Sin dato' : `${margin}%`}</dd>
        </div>
      </dl>

      {reviewOnly && (
        <div className="product-lia-review-cost" role="note">
          <span>{historicalCostReview ? 'Costo registrado actualmente en el catálogo' : 'Costo actual del catálogo'}</span>
          <strong>{product.cost !== null && product.cost !== undefined && product.cost !== '' && Number.isFinite(Number(product.cost))
            ? `$${Number(product.cost).toFixed(2)}`
            : 'No disponible'}</strong>
        </div>
      )}

      {detailRows?.length > 0 && <section className="product-card-context" aria-label={detailsLabel}>
        <ProductDetails rows={detailRows} />
      </section>}

      {!reviewOnly && (primaryKind || secondaryKinds.length > 0 || canShowMenu) && (
        <footer className="product-card-actions">
          {primaryKind && <div className="product-card-primary-action">{renderAction(primaryKind, true)}</div>}
          {secondaryKinds.length > 0 && <div className="product-card-secondary-actions">
            {secondaryKinds.map((kind) => {
              if (kind === 'batches') return <button key={kind} type="button" className="ui-button ui-button--secondary ui-button--sm product-card-action" onClick={() => onManageBatches(product.id)} disabled={!isActive}>Lotes e historial</button>;
              if (kind === 'inventory-entry') return <Fragment key={kind}>{renderAction(kind)}</Fragment>;
              if (kind === 'edit') return <Fragment key={kind}>{renderAction(kind)}</Fragment>;
              if (kind === 'recovery') return <button key={kind} type="button" className="ui-button ui-button--secondary ui-button--sm product-card-action" onClick={() => onOpenRecovery(product)}>Verificar Cloud</button>;
              if (kind === 'waste') return <button key={kind} type="button" className="ui-button ui-button--secondary ui-button--sm product-card-action" onClick={() => onOpenWaste(product)}>Merma</button>;
              return null;
            })}
          </div>}
          {canShowMenu && <details className="product-card-more" onKeyDown={handleMenuKeyDown} onToggle={(event) => setMenuOpen(event.currentTarget.open)}>
            <summary role="button" aria-expanded={menuOpen} aria-label={`Más acciones para ${product.name || 'producto'}`}>
              <span aria-hidden="true">···</span><span>Más acciones</span>
            </summary>
            <div className="product-card-more-panel">
              {canToggle && <button type="button" onClick={(event) => runMenuAction(event, () => onToggleStatus(product))}>
                {isActive ? 'Desactivar producto' : 'Activar producto'}
              </button>}
              {canDelete && <button type="button" className="product-card-more-delete" disabled={!isActive} onClick={(event) => runMenuAction(event, () => onDelete(product))}>
                Eliminar producto
              </button>}
            </div>
          </details>}
        </footer>
      )}
    </article>
  );
}
