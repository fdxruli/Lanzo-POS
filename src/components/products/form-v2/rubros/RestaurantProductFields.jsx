import ProductExpirationFields from '../components/ProductExpirationFields';
import RestauranteFields from '../../fieldsets/RestauranteFields';
import { getSaleTypeForIngredientUnit, INGREDIENT_UNITS, normalizeIngredientUnit } from '../../../../utils/ingredientConfiguration';

export default function RestaurantProductFields({ values, errors, onFieldChange, onExpirationMode, onManageRecipe, isEditing = false, section = 'all' }) {
  const isDish = values.restaurantType === 'dish';
  const isIngredient = values.restaurantType === 'ingredient';
  const selectedIngredientUnit = normalizeIngredientUnit(values.unit);
  const hasKnownIngredientUnit = INGREDIENT_UNITS.some((unit) => unit.value === selectedIngredientUnit);
  const setIngredientUnit = (unit) => {
    const canonicalUnit = normalizeIngredientUnit(unit);
    onFieldChange('unit', canonicalUnit);
    onFieldChange('saleType', getSaleTypeForIngredientUnit(canonicalUnit));
  };
  if (section === 'commercial') {
    if (isDish) return null;
    return <div className="product-form-v2__field"><label htmlFor="product-v2-restaurant-unit">Unidad</label>{isIngredient ? <select id="product-v2-restaurant-unit" value={selectedIngredientUnit} onChange={(event) => setIngredientUnit(event.target.value)}>
      {!hasKnownIngredientUnit && <option value={selectedIngredientUnit}>Unidad legacy: {selectedIngredientUnit}</option>}
      {INGREDIENT_UNITS.map((unit) => <option key={unit.value} value={unit.value}>{unit.label}</option>)}
    </select> : <input id="product-v2-restaurant-unit" value={values.unit} onChange={(event) => onFieldChange('unit', event.target.value)} />}</div>;
  }

  if (section === 'details') {
    return isDish ? <div id="product-v2-recipe" role="group" aria-label="Preparación y venta" aria-invalid={Boolean(errors.recipe)}
      aria-describedby={errors.recipe ? 'product-v2-recipe-error' : undefined} tabIndex={-1} data-product-form-prevent-submit className="product-form-v2__subsection">
      <RestauranteFields productType="sellable" setProductType={() => {}} hideTypeSelector visualVariant="product-form-v2" onManageRecipe={onManageRecipe} printStation={values.printStation} setPrintStation={(value) => onFieldChange('printStation', value)} prepTime={values.prepTime} setPrepTime={(value) => onFieldChange('prepTime', value)} modifiers={values.modifiers} setModifiers={(value) => onFieldChange('modifiers', value)} />
      {errors.recipe && <small id="product-v2-recipe-error" className="product-form-v2__error" role="alert">{errors.recipe}</small>}
    </div> : <ProductExpirationFields values={values} errors={errors} onExpirationMode={onExpirationMode}
      onFieldChange={onFieldChange} isEditing={isEditing} />;
  }

  if (isDish) return <div id="product-v2-recipe" role="group" aria-label="Preparación y venta" aria-invalid={Boolean(errors.recipe)}
    aria-describedby={errors.recipe ? 'product-v2-recipe-error' : undefined} tabIndex={-1} data-product-form-prevent-submit className="product-form-v2__subsection">
    <h4>Preparación y venta</h4>
    <RestauranteFields productType="sellable" setProductType={() => {}} hideTypeSelector visualVariant="product-form-v2" onManageRecipe={onManageRecipe} printStation={values.printStation} setPrintStation={(value) => onFieldChange('printStation', value)} prepTime={values.prepTime} setPrepTime={(value) => onFieldChange('prepTime', value)} modifiers={values.modifiers} setModifiers={(value) => onFieldChange('modifiers', value)} />
    {errors.recipe && <small id="product-v2-recipe-error" className="product-form-v2__error" role="alert">{errors.recipe}</small>}
  </div>;

  return <>
    <div className="product-form-v2__field"><label htmlFor="product-v2-restaurant-unit">Unidad</label>{isIngredient ? <select id="product-v2-restaurant-unit" value={selectedIngredientUnit} onChange={(event) => setIngredientUnit(event.target.value)}>
      {!hasKnownIngredientUnit && <option value={selectedIngredientUnit}>Unidad legacy: {selectedIngredientUnit}</option>}
      {INGREDIENT_UNITS.map((unit) => <option key={unit.value} value={unit.value}>{unit.label}</option>)}
    </select> : <input id="product-v2-restaurant-unit" value={values.unit} onChange={(event) => onFieldChange('unit', event.target.value)} />}</div>
    <ProductExpirationFields values={values} errors={errors} onExpirationMode={onExpirationMode}
      onFieldChange={onFieldChange} isEditing={isEditing} />
  </>;
}
