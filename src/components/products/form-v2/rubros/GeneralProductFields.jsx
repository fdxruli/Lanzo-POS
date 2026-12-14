import ProductExpirationFields from '../components/ProductExpirationFields';
import { isCanonicalProductUnit, PRODUCT_SALE_UNITS } from '../../../../utils/productUnitConfiguration';

export default function GeneralProductFields({ values, errors, onFieldChange, onExpirationMode, isEditing = false, section = 'all', disabled = false }) {
  const unitField = <div className="product-form-v2__field product-form-v2__field--compact"><label htmlFor="product-v2-general-unit">Unidad de venta</label><select id="product-v2-general-unit" value={values.unit} disabled={disabled} onChange={(event) => onFieldChange('unit', event.target.value)}>{values.unit && !isCanonicalProductUnit(values.unit) && <option value={values.unit}>Unidad anterior: {values.unit}</option>}{PRODUCT_SALE_UNITS.map((unit) => <option key={unit.value} value={unit.value}>{unit.label}</option>)}</select></div>;
  if (section === 'commercial') return unitField;
  if (section === 'details') return <ProductExpirationFields values={values} errors={errors} onExpirationMode={onExpirationMode} onFieldChange={onFieldChange} isEditing={isEditing} disabled={disabled} />;
  return <>{unitField}<ProductExpirationFields values={values} errors={errors} onExpirationMode={onExpirationMode} onFieldChange={onFieldChange} isEditing={isEditing} disabled={disabled} /></>;
}
