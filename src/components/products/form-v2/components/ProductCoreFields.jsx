import { ScanLine } from 'lucide-react';
export default function ProductCoreFields({ values, errors, onFieldChange, onScan, barcodeMatches = [], barcodeLookupFailed = false, cloudBarcodeConflict = false, onEditExisting }) {
  return <section className="product-form-v2__core" aria-label="Datos principales">
    <div className="product-form-v2__field product-form-v2__field--wide">
      <label htmlFor="product-v2-name">Nombre del producto <span aria-hidden="true">*</span></label>
      <input id="product-v2-name" value={values.name} onChange={(event) => onFieldChange('name', event.target.value)} aria-invalid={Boolean(errors.name)} aria-describedby={errors.name ? 'product-v2-name-error' : undefined} autoComplete="off" />
      {errors.name && <small id="product-v2-name-error" className="product-form-v2__error" role="alert">{errors.name}</small>}
    </div>
    <div className="product-form-v2__field product-form-v2__barcode product-form-v2__field--wide">
      <label htmlFor="product-v2-barcode">Código de barras</label>
      <div className="product-form-v2__barcode-control">
        <input id="product-v2-barcode" data-scanner-physical-capture="true" aria-invalid={Boolean(errors.barcode || barcodeMatches.length || cloudBarcodeConflict)} aria-describedby={[errors.barcode ? 'product-v2-barcode-error' : '', barcodeMatches.length || cloudBarcodeConflict || barcodeLookupFailed ? 'product-v2-barcode-warning' : ''].filter(Boolean).join(' ') || undefined} value={values.barcode} onChange={(event) => onFieldChange('barcode', event.target.value)} inputMode="numeric" />
        <button type="button" className="product-form-v2__scanner-button" onClick={onScan} aria-label="Escanear código de barras"><ScanLine size={18} aria-hidden="true" /></button>
      </div>
      {barcodeMatches.length > 0 && <aside id="product-v2-barcode-warning" className="product-form-v2__barcode-warning" role="status">
        <strong>Este código de barras ya está registrado.</strong>
        {barcodeMatches.map((product) => <section key={product.id} className="product-form-v2__barcode-match">
          <p><strong>{product.name || 'Producto sin nombre'}</strong> · {product.isActive === false ? 'Inactivo' : 'Activo'}</p>
          <small>Código: {product.barcode}{product.trackStock !== false ? ` · Stock: ${product.stock ?? 0}` : ' · Sin control de stock'}</small>
          <div className="product-form-v2__barcode-actions">
            <details><summary>Ver producto</summary><p>Precio: {product.price ?? 0}{product.sku ? ` · SKU: ${product.sku}` : ''}</p></details>
            {onEditExisting && <button type="button" onClick={() => onEditExisting(product)}>Editar existente</button>}
            <button type="button" onClick={() => document.getElementById('product-v2-barcode')?.select()}>Cambiar código</button>
          </div>
        </section>)}
      </aside>}
      {!barcodeMatches.length && cloudBarcodeConflict && <small id="product-v2-barcode-warning" className="product-form-v2__error" role="alert">Cloud rechazó la operación por un código de barras o SKU duplicado en el catálogo remoto. Sincroniza el catálogo antes de volver a intentarlo.</small>}
      {!barcodeMatches.length && !cloudBarcodeConflict && barcodeLookupFailed && <small id="product-v2-barcode-warning" className="product-form-v2__error" role="alert">No se pudo comprobar el código local. El guardado volverá a comprobarlo.</small>}
      {errors.barcode && <small id="product-v2-barcode-error" className="product-form-v2__error" role="alert">{errors.barcode}</small>}
    </div>
  </section>;
}
