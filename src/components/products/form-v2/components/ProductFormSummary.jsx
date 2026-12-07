const ERROR_LABELS = {
  name: 'Nombre del producto', barcode: 'Código de barras', cost: 'Costo', margin: 'Margen', price: 'Precio de venta',
  stock: 'Existencias', minStock: 'Alerta de stock bajo', maxStock: 'Stock máximo', location: 'Ubicación',
  purchaseUnit: 'Unidad de compra', conversionFactor: 'Contenido de compra', purchaseCost: 'Costo de compra',
  expirationMode: 'Modo de caducidad', expiryDate: 'Fecha de caducidad', shelfLifeValue: 'Vida útil',
  manufacturerBatchId: 'Lote del fabricante', pharmacyKind: 'Tipo de artículo', compositionIngredients: 'Composición',
  commercialPresentation: 'Presentación comercial', dosageFormCode: 'Forma farmacéutica', sanitaryFraction: 'Fracción sanitaria',
  isAntibiotic: 'Control de antibiótico', quickVariants: 'Variantes', recipe: 'Receta', categoryId: 'Categoría', description: 'Descripción'
};

export default function ProductFormSummary({ errors, onNavigate }) {
  const fieldErrors = Object.entries(errors.fieldErrors || {});
  if (!errors.globalErrors?.length && !fieldErrors.length) return null;
  return <div className="product-form-v2__error-summary" role="alert" tabIndex="-1" aria-labelledby="product-v2-error-title">
    <strong id="product-v2-error-title">No se puede guardar todavía.</strong>
    {errors.globalErrors?.[0] && <span>{errors.globalErrors[0]}</span>}
    {fieldErrors.length > 0 && <ul>
      {fieldErrors.map(([field, message]) => <li key={field}>
        <button type="button" onClick={() => onNavigate?.(field)}>
          <span>{ERROR_LABELS[field] || 'Campo del formulario'}:</span> {message}
        </button>
      </li>)}
    </ul>}
  </div>;
}
