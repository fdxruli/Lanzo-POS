import { CANONICAL_BUSINESS_TYPES } from '../../../../utils/businessType';
import { getProductRubroCapabilities, resolveProductDomainRubro } from '../../../../services/products/productDomainPolicy';

const CONVERSION_UI_SUPPORT = new Set([
  CANONICAL_BUSINESS_TYPES.ABARROTES,
  CANONICAL_BUSINESS_TYPES.HARDWARE
]);

export const PRODUCT_RUBRO_CONFIG = {
  [CANONICAL_BUSINESS_TYPES.ABARROTES]: {
    label: 'Abarrotes', detailTitle: 'Forma de venta y abastecimiento', defaultSaleType: 'unit',
    productTypeOptions: [
      { value: 'unit', label: 'Unidad', description: 'Vendes una pieza o unidad.' },
      { value: 'bulk', label: 'A granel', description: 'Vendes por peso, volumen o medida.' },
      { value: 'fractioned', label: 'Fraccionado', description: 'Compras una presentación y vendes unidades menores.' }
    ]
  },
  [CANONICAL_BUSINESS_TYPES.HARDWARE]: {
    productTypeOptions: [
      { value: 'unit', label: 'Por pieza', description: 'Vendes una pieza o unidad completa.' },
      { value: 'bulk', label: 'Por medida o peso', description: 'Vendes por metro, peso, volumen u otra medida.' },
      { value: 'fractioned', label: 'Fraccionado', description: 'Compras una presentación y vendes unidades menores.' }
    ],
    label: 'Ferretería', detailTitle: 'Medidas, venta y abastecimiento', defaultSaleType: 'unit'
  },
  [CANONICAL_BUSINESS_TYPES.VERDULERIA_FRUTERIA]: {
    label: 'Verdulería y frutería', detailTitle: 'Duración y conservación', defaultSaleType: 'bulk'
  },
  [CANONICAL_BUSINESS_TYPES.APPAREL]: {
    label: 'Ropa y accesorios', detailTitle: 'Tallas, colores y variantes', defaultSaleType: 'unit'
  },
  [CANONICAL_BUSINESS_TYPES.FARMACIA]: {
    label: 'Farmacia', detailTitle: 'Datos farmacéuticos', defaultSaleType: 'unit', strictExpiry: true
  },
  [CANONICAL_BUSINESS_TYPES.FOOD_SERVICE]: {
    label: 'Restaurante', detailTitle: 'Preparación y venta', defaultSaleType: 'unit',
    productTypeOptions: [
      { value: 'dish', label: 'Platillo', description: 'Se prepara y puede llevar receta.' },
      { value: 'drink', label: 'Bebida', description: 'Producto listo para vender.' },
      { value: 'ready', label: 'Producto listo', description: 'Se vende sin preparación.' },
      { value: 'ingredient', label: 'Insumo', description: 'Material para inventario y recetas.' }
    ]
  },
  [CANONICAL_BUSINESS_TYPES.OTRO]: {
    label: 'General', detailTitle: 'Detalles del producto', defaultSaleType: 'unit'
  }
};

export const getProductRubroConfig = (rubro) => {
  const resolved = resolveProductDomainRubro(rubro);
  if (!resolved.value) {
    return {
      label: 'Rubro no identificado', detailTitle: 'Detalles del producto', defaultSaleType: 'unit',
      supports: { alerts: false, expiry: false, conversion: false, variants: false }
    };
  }
  const config = PRODUCT_RUBRO_CONFIG[resolved.value] || PRODUCT_RUBRO_CONFIG[CANONICAL_BUSINESS_TYPES.OTRO];
  const capabilities = getProductRubroCapabilities(resolved.value);
  return {
    ...config,
    supports: {
      alerts: capabilities.includes('minmax'),
      expiry: capabilities.includes('expiry'),
      conversion: CONVERSION_UI_SUPPORT.has(resolved.value),
      variants: capabilities.includes('variants')
    }
  };
};

export const normalizeProductRubro = (rubro) => resolveProductDomainRubro(rubro).value || null;
