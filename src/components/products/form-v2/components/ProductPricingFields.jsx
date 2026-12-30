import { getProductMarginError } from '../domain/fractionedPricing';
import { getProductUnitName } from '../../../../utils/productUnitConfiguration';

export default function ProductPricingFields({ values, errors = {}, onCostChange, onPriceChange, onMarginChange, isIngredient = false }) {
  const isFractioned = values.saleMode === 'fractioned' || values.conversionFactor?.enabled === true;
  const unitName = getProductUnitName(values.unit);
  const marginError = getProductMarginError(values.margin, values.cost ?? '');
  const costLabel = `Costo por ${unitName}`;
  const priceLabel = `Precio de venta por ${unitName}`;
  const costUnknown = values.cost === '' || values.cost === null || values.cost === undefined;
  const marginHint = marginError
    || (costUnknown ? 'Costo sin registrar; captura el precio manualmente.'
      : Number(values.cost) === 0 ? 'Costo registrado en cero; captura el precio manualmente.' : '');

  return <section className="product-form-v2__pricing-section" aria-labelledby="product-v2-pricing-heading">
    <header className="product-form-v2__section-heading">
      <h3 id="product-v2-pricing-heading">Costo y precio</h3>
    </header>
    <div className={`product-form-v2__pricing${isFractioned ? ' product-form-v2__pricing--fractioned' : ''}${isIngredient ? ' product-form-v2__pricing--ingredient' : ''}`}>
      {!isFractioned && <div className="product-form-v2__field product-form-v2__field--cost">
        <label htmlFor="product-v2-cost">{costLabel}</label>
        <input id="product-v2-cost" type="number" min="0" step="0.01" value={values.cost} onChange={(event) => onCostChange(event.target.value)} aria-invalid={Boolean(errors.cost)} aria-describedby={errors.cost ? 'product-v2-cost-error' : undefined} />
        {errors.cost && <small id="product-v2-cost-error" className="product-form-v2__error" role="alert">{errors.cost}</small>}
      </div>}
      {isIngredient ? <p className="product-form-v2__help">El costo del insumo se utiliza para calcular el costo de las recetas.</p> : <>
        <div className="product-form-v2__field product-form-v2__field--price">
          <label htmlFor="product-v2-price">{priceLabel} <span aria-hidden="true">*</span></label>
          <input id="product-v2-price" type="number" min="0" step="0.01" value={values.price} onChange={(event) => onPriceChange(event.target.value)} aria-invalid={Boolean(errors.price)} aria-describedby={errors.price ? 'product-v2-price-error' : undefined} />
          {errors.price && <small id="product-v2-price-error" className="product-form-v2__error" role="alert">{errors.price}</small>}
        </div>
        <div className="product-form-v2__field product-form-v2__field--margin">
          <label htmlFor="product-v2-margin">Margen</label>
          <div className="product-form-v2__suffix">
            <input id="product-v2-margin" type="number" step="any" value={values.margin} onChange={(event) => onMarginChange(event.target.value)} aria-invalid={Boolean(marginError)} aria-describedby={marginHint ? 'product-v2-margin-help' : undefined} />
            <span>%</span>
          </div>
          {marginHint && <small id="product-v2-margin-help" className={marginError ? 'product-form-v2__error' : 'product-form-v2__hint'} role={marginError ? 'alert' : undefined}>{marginHint}</small>}
        </div>
      </>}
    </div>
  </section>;
}
