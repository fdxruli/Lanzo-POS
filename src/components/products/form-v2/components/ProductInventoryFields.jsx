import { getProductUnitShortLabel } from '../../../../utils/productUnitConfiguration';

export default function ProductInventoryFields({ values, errors, onTrackStock, onFieldChange, isEditing = false, isPharmacy = false, disabled = false }) {
  const unit = getProductUnitShortLabel(values.unit);
  const isFractioned = values.saleMode === 'fractioned' || values.conversionFactor?.enabled === true;
  // Scrolling to another section must not step a focused numeric threshold.
  const handleMinStockWheel = (event) => {
    if (event.currentTarget === event.currentTarget.ownerDocument.activeElement) {
      event.currentTarget.blur();
    }
  };
  const stockLabel = `${isEditing ? 'Existencia actual' : 'Existencia inicial'} (${unit})`;
  return <section className="product-form-v2__inventory" aria-labelledby="product-v2-inventory-heading">
    <header className="product-form-v2__section-heading"><h3 id="product-v2-inventory-heading">Inventario</h3></header>
    <div className="product-form-v2__toggle">
      <div id="product-v2-track-stock-label" className="product-form-v2__toggle-copy"><strong>Controlar inventario</strong></div>
      <input id="product-v2-track-stock" className="product-form-v2__toggle-input" type="checkbox" checked={values.trackStock} disabled={disabled} onChange={(event) => onTrackStock(event.target.checked)} aria-labelledby="product-v2-track-stock-label" />
      <label className="product-form-v2__toggle-control" htmlFor="product-v2-track-stock"><span /></label>
    </div>
    {values.trackStock && <div className="product-form-v2__inventory-fields">
      <div className="product-form-v2__field"><label htmlFor="product-v2-stock">{stockLabel}</label>{isEditing ? <><output id="product-v2-stock" tabIndex={-1}>{values.stock} {unit}</output><small className="product-form-v2__help">Ajusta existencias desde Recepción o Lotes.</small></> : isPharmacy ? <><output id="product-v2-stock" tabIndex={-1}>0 {unit}</output><small className="product-form-v2__help">La recepción se registra después.</small></> : <><input id="product-v2-stock" type="number" min="0" step="any" value={values.stock} onChange={(event) => onFieldChange('stock', event.target.value)} aria-invalid={Boolean(errors.stock)} aria-describedby={errors.stock ? 'product-v2-stock-error' : undefined} />{errors.stock && <small id="product-v2-stock-error" className="product-form-v2__error" role="alert">{errors.stock}</small>}{isFractioned && <small className="product-form-v2__help">Existencias disponibles para venta, en la unidad indicada.</small>}</>}</div>
      <div className="product-form-v2__field"><label htmlFor="product-v2-min-stock">Alerta de stock bajo</label><input id="product-v2-min-stock" type="number" min="0" step="any" value={values.minStock} disabled={disabled} onWheel={handleMinStockWheel} onChange={(event) => onFieldChange('minStock', event.target.value)} aria-invalid={Boolean(errors.minStock)} aria-describedby={errors.minStock ? 'product-v2-min-stock-error' : undefined} />{errors.minStock && <small id="product-v2-min-stock-error" className="product-form-v2__error" role="alert">{errors.minStock}</small>}</div>
    </div>}
  </section>;
}
