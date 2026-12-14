import { CANONICAL_BUSINESS_TYPES, normalizeBusinessType, normalizeBusinessTypes } from '../../utils/businessType';
import { getPharmacyClassification } from '../../utils/pharmacyClassification';
import { hasInventoryRecipe } from '../../services/inventory/inventoryEntryEligibility';
import { getProductRubroConfig } from './form-v2/config/productRubroConfig';
import { getProductUnitShortLabel, normalizePurchaseUnit, resolveProductSaleUnit } from '../../utils/productUnitConfiguration';
import { getPharmacyProductSearchSummary } from '../../services/pharmacy/pharmacyProductSearch';
import { getProductExpirationMode } from '../../utils/expirationPolicy';
import { resolveEffectiveProductRubro } from '../../services/products/productDomainPolicy';

const EXPIRATION_MODES = new Set(['STRICT', 'SHELF_LIFE']);
const USABLE_EXPIRY_STATUSES = new Set(['expired', 'expires_today', 'valid']);

const RESTAURANT_TYPES = new Set(['dish', 'drink', 'ready', 'ingredient']);
const RESTAURANT_TYPE_LABELS = {
  dish: 'Platillo',
  drink: 'Bebida',
  ready: 'Producto listo',
  ingredient: 'Insumo'
};

const textValue = (value) => (typeof value === 'string' ? value.trim() : '');
const numericValue = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const formatCount = (value) => new Intl.NumberFormat('es-MX', { maximumFractionDigits: 4 }).format(value);
const hasRecordedSaleUnit = (product = {}) => [
  product.unit,
  product.bulkData?.sale?.unit,
  product.bulk_data?.sale?.unit,
  product.bulkData?.unit,
  product.bulk_data?.unit,
  product.bulkData?.purchase?.unit,
  product.bulk_data?.purchase?.unit,
  product.measurementUnit,
  product.saleUnit
].some((value) => String(value ?? '').trim());

const resolveRestaurantType = (product) => {
  const persistedType = textValue(
    product.restaurantType
      || product.restaurant_type
      || product.metadata?.restaurantType
      || product.metadata?.restaurant_type
  ).toLowerCase();
  if (RESTAURANT_TYPES.has(persistedType)) return persistedType;

  const productType = product.productType || product.product_type;
  return productType === 'ingredient' ? 'ingredient' : null;
};

export const resolveProductCardContext = (product = {}, activeRubros = []) => {
  const rubros = normalizeBusinessTypes(activeRubros, null).filter(Boolean);
  const effectiveRubro = resolveEffectiveProductRubro(product);
  if (effectiveRubro.source === 'pharmacy_evidence') {
    return {
      rubro: effectiveRubro.value,
      source: 'product_evidence',
      isAmbiguous: false,
      evidenceConflict: effectiveRubro.evidenceConflict
    };
  }
  const registeredRubro = [
    product.rubroContext,
    product.rubro_context,
    product.metadata?.rubro_context,
    product.metadata?.rubroContext
  ].map((value) => normalizeBusinessType(value, null)).find(Boolean);

  if (registeredRubro && rubros.includes(registeredRubro)) {
    return { rubro: registeredRubro, source: 'product', isAmbiguous: false };
  }

  if (rubros.length === 1) {
    return { rubro: rubros[0], source: 'business', isAmbiguous: false };
  }

  return { rubro: null, source: 'common', isAmbiguous: true };
};

export const canDisplayOperationalProductExpiry = (
  product = {},
  expiryState = null,
  { activeRubros = [], getFeaturesForRubro } = {}
) => {
  if (!expiryState?.expiryDate || !USABLE_EXPIRY_STATUSES.has(expiryState.status)) return false;

  const pharmacy = getPharmacyClassification(product);
  if (pharmacy.recorded && pharmacy.kind === 'medicine') return true;

  const expirationMode = String(getProductExpirationMode(product)).toUpperCase();
  if (!EXPIRATION_MODES.has(expirationMode)) return false;

  const context = resolveProductCardContext(product, activeRubros);
  if (context.rubro === CANONICAL_BUSINESS_TYPES.APPAREL) return false;

  return normalizeBusinessTypes(activeRubros, null).some((rubro) => (
    getProductRubroConfig(rubro)?.supports?.expiry === true
      && typeof getFeaturesForRubro === 'function'
      && getFeaturesForRubro(rubro)?.hasExpiry === true
  ));
};

export const shouldOfferProductWasteAction = (
  product = {},
  presentation = {},
  { activeRubros = [], getFeaturesForRubro } = {}
) => {
  if (presentation.canDisplayWaste) return true;

  const context = resolveProductCardContext(product, activeRubros);
  if (!context.isAmbiguous || typeof getFeaturesForRubro !== 'function') return false;

  const activeRestaurant = normalizeBusinessTypes(activeRubros, null)
    .includes(CANONICAL_BUSINESS_TYPES.FOOD_SERVICE);
  const restaurantFeatures = activeRestaurant
    ? getFeaturesForRubro(CANONICAL_BUSINESS_TYPES.FOOD_SERVICE)
    : null;

  return restaurantFeatures?.hasWaste === true && hasInventoryRecipe(product);
};

export const resolveProductCardPresentation = (
  product = {},
  { activeRubros = [], getFeaturesForRubro } = {}
) => {
  const context = resolveProductCardContext(product, activeRubros);
  const features = context.rubro && typeof getFeaturesForRubro === 'function'
    ? getFeaturesForRubro(context.rubro)
    : null;
  const rubroConfig = context.rubro ? getProductRubroConfig(context.rubro) : null;
  const pharmacy = getPharmacyClassification(product);
  const pharmacySummary = getPharmacyProductSearchSummary(product);
  const laboratory = textValue(product.laboratory || product.laboratorio);
  const laboratoryId = textValue(product.laboratoryId || product.laboratory_id);
  const hasPharmacyFields = Boolean(
    pharmacy.recorded
      || pharmacySummary.activeSubstance
      || pharmacySummary.concentration
      || pharmacySummary.dosageForm
      || pharmacySummary.presentation
      || laboratory
      || laboratoryId
  );
  const restaurantType = context.rubro === CANONICAL_BUSINESS_TYPES.FOOD_SERVICE
    ? resolveRestaurantType(product)
    : null;
  const saleUnitLabel = hasRecordedSaleUnit(product)
    ? getProductUnitShortLabel(resolveProductSaleUnit(product))
    : '';

  return {
    ...context,
    features,
    rubroConfig,
    pharmacy,
    pharmacySummary,
    saleUnitLabel,
    isMedicineRecord: pharmacy.recorded && pharmacy.kind === 'medicine',
    showPharmacyDetails: context.rubro === CANONICAL_BUSINESS_TYPES.FARMACIA
      && pharmacy.kind !== 'other'
      && hasPharmacyFields,
    restaurantType,
    restaurantTypeLabel: RESTAURANT_TYPE_LABELS[restaurantType] || null,
    hasRecipe: hasInventoryRecipe(product),
    canDisplayExpiry: Boolean(rubroConfig?.supports?.expiry && (
      features?.hasExpiry || context.source === 'product_evidence'
    )),
    canDisplayConversion: Boolean(rubroConfig?.supports?.conversion && features?.hasBulk),
    canDisplayVariants: Boolean(rubroConfig?.supports?.variants && features?.hasVariants),
    canDisplayMinMax: Boolean(rubroConfig?.supports?.alerts && features?.hasMinMax),
    canDisplayWaste: Boolean(features?.hasWaste),
    canDisplaySKU: Boolean(features?.hasSKU),
    canDisplayWholesale: Boolean(features?.hasWholesale),
    canDisplayRecipes: Boolean(features?.hasRecipes)
  };
};

export const buildProductCardDetailRows = ({
  product = {},
  presentation = {},
  batchSummary = null,
  isTracked = false,
  showSaleUnit = true,
  expiryDateLabel = null,
  recommendedDateLabel = null,
  shelfLife = null,
  laboratoryRecord = null,
  laboratoryName = '',
  laboratoryId = ''
} = {}) => {
  const rows = [];
  const rubro = presentation.rubro;
  const features = presentation.features;
  const saleUnit = resolveProductSaleUnit(product);
  const saleUnitLabel = presentation.saleUnitLabel || '';
  const resolvedLaboratoryName = textValue(laboratoryName || product.laboratory || product.laboratorio);
  const resolvedLaboratoryId = textValue(laboratoryId || product.laboratoryId || product.laboratory_id);
  const add = (label, value, group = 'context') => {
    if (value !== null && value !== undefined && String(value).trim() !== '') {
      rows.push({ label, value: String(value), group });
    }
  };

  if (rubro !== CANONICAL_BUSINESS_TYPES.APPAREL && saleUnitLabel && showSaleUnit) {
    add('Unidad de venta', saleUnitLabel, 'commercial');
  }

  if (presentation.showPharmacyDetails) {
    const details = presentation.pharmacySummary || {};
    add('Principios activos', details.activeSubstance, 'pharmacy');
    add('Concentración', details.concentration, 'pharmacy');
    add('Forma farmacéutica', details.dosageForm, 'pharmacy');
    add('Presentación farmacéutica', details.presentation, 'pharmacy');

    if (laboratoryRecord?.name) {
      add('Laboratorio', laboratoryRecord.name, 'pharmacy');
    } else if (resolvedLaboratoryName) {
      add('Laboratorio', `${resolvedLaboratoryName} · No verificado`, 'pharmacy');
    } else if (resolvedLaboratoryId) {
      add('Laboratorio', 'No resuelto en el catálogo vigente', 'pharmacy');
    }

    if (presentation.pharmacy?.recorded) {
      const classification = presentation.pharmacy.status === 'confirmed' && presentation.pharmacy.fraction
        ? `Fracción ${presentation.pharmacy.fraction}`
        : 'Pendiente de confirmar';
      add('Clasificación sanitaria', classification, 'pharmacy');
    }
  }

  if (rubro === CANONICAL_BUSINESS_TYPES.ABARROTES || rubro === CANONICAL_BUSINESS_TYPES.HARDWARE) {
    const saleType = product.saleType || product.sale_type;
    const conversion = product.conversionFactor || product.conversion_factor || {};
    const bulkData = product.bulkData || product.bulk_data || {};
    const purchaseUnit = normalizePurchaseUnit(
      conversion.purchaseUnit
        || conversion.purchase_unit
        || bulkData.purchase?.unit
        || bulkData.purchaseUnit
        || ''
    );
    const conversionFactor = numericValue(conversion.factor);
    const isFractioned = conversion.enabled === true || (product.saleMode || product.sale_mode) === 'fractioned';

    if (isFractioned) add('Modo de venta', 'Fraccionado', 'commercial');
    else if (saleType === 'bulk' && presentation.canDisplayConversion) {
      add('Modo de venta', rubro === CANONICAL_BUSINESS_TYPES.HARDWARE
        ? `Por medida o peso · ${saleUnitLabel}`
        : `A granel · ${saleUnitLabel}`, 'commercial');
    } else if (saleType === 'unit') {
      const hardwareMode = rubro === CANONICAL_BUSINESS_TYPES.HARDWARE
        ? (saleUnit === 'pza' ? 'Por pieza' : `Por medida · ${saleUnitLabel}`)
        : 'Por unidad';
      add('Modo de venta', hardwareMode, 'commercial');
    }

    if (purchaseUnit) add('Presentación de compra', purchaseUnit, 'supply');
    if (isFractioned && purchaseUnit && conversionFactor !== null && conversionFactor > 0) {
      add('Conversión', `1 ${purchaseUnit} = ${formatCount(conversionFactor)} ${saleUnitLabel}`, 'supply');
    }

    add('Código de barras', textValue(product.barcode || product.barcode_key), 'commercial');
    add('Ubicación', textValue(product.location), 'supply');

    if (presentation.canDisplayMinMax && isTracked) {
      const minimum = numericValue(product.minStock ?? product.min_stock);
      const maximum = numericValue(product.maxStock ?? product.max_stock);
      if (minimum !== null) add('Existencias mínimas', formatCount(minimum), 'supply');
      if (maximum !== null) add('Existencias máximas', formatCount(maximum), 'supply');
    }

    const tiers = product.wholesaleTiers || product.wholesale_tiers;
    if (presentation.canDisplayWholesale && Array.isArray(tiers) && tiers.length > 0) {
      add('Mayoreo', `${tiers.length} ${tiers.length === 1 ? 'nivel configurado' : 'niveles configurados'}`, 'supply');
    }
  } else if (rubro === CANONICAL_BUSINESS_TYPES.VERDULERIA_FRUTERIA) {
    const saleType = product.saleType || product.sale_type;
    if (saleType === 'bulk' && features?.hasBulk) add('Modo de venta', `Por peso · ${saleUnitLabel}`, 'commercial');
    else if (saleType === 'unit') add('Modo de venta', 'Por pieza', 'commercial');

    const conservation = textValue(
      product.conservation
        || product.conservationInstructions
        || product.preservationInstructions
        || product.storageInstructions
    );
    add('Conservación', conservation, 'product');
    add('Código de barras', textValue(product.barcode || product.barcode_key), 'commercial');
  } else if (rubro === CANONICAL_BUSINESS_TYPES.APPAREL) {
    if (presentation.canDisplayVariants) {
      const sizes = Array.isArray(batchSummary?.variantSizes) ? batchSummary.variantSizes : [];
      const colors = Array.isArray(batchSummary?.variantColors) ? batchSummary.variantColors : [];
      const variantCount = Number(batchSummary?.completeVariantCount ?? batchSummary?.variantCount) || 0;
      const partialVariantCount = Number(batchSummary?.partialVariantCount) || 0;
      if (sizes.length > 0) add('Tallas', sizes.join(', '), 'variants');
      if (colors.length > 0) add('Colores', colors.join(', '), 'variants');
      if (variantCount > 0) add('Combinaciones completas', formatCount(variantCount), 'variants');
      if (partialVariantCount > 0) add('Registros históricos parciales', formatCount(partialVariantCount), 'variants');
      else if (variantCount === 0 && (product.hasVariants === true || product.has_variants === true)) {
        add('Variantes', 'Configuradas; combinaciones no disponibles en esta lectura', 'variants');
      }
    }
  } else if (rubro === CANONICAL_BUSINESS_TYPES.FOOD_SERVICE) {
    add('Tipo de producto', presentation.restaurantTypeLabel, 'product');
    if (presentation.canDisplayRecipes && presentation.hasRecipe) add('Estado de receta', 'Configurada', 'preparation');
    add('Estación de preparación', textValue(product.printStation || product.print_station), 'preparation');
    const prepTime = numericValue(product.prepTime ?? product.prep_time);
    if (prepTime !== null && prepTime >= 0) add('Tiempo de preparación', `${formatCount(prepTime)} min`, 'preparation');
    const conservation = textValue(
      product.conservation
        || product.conservationInstructions
        || product.preservationInstructions
        || product.storageInstructions
    );
    add('Conservación', conservation, 'product');
    add('Código de barras', textValue(product.barcode || product.barcode_key), 'commercial');
  } else {
    add('Código de barras', textValue(product.barcode || product.barcode_key), 'commercial');
  }

  if (presentation.canDisplaySKU && rubro !== CANONICAL_BUSINESS_TYPES.HARDWARE && rubro !== CANONICAL_BUSINESS_TYPES.APPAREL) {
    add('SKU', textValue(product.sku), 'commercial');
  }

  if (presentation.canDisplayExpiry && isTracked && expiryDateLabel) {
    add('Próxima caducidad', expiryDateLabel, 'expiry');
  }
  if (presentation.canDisplayExpiry && isTracked && shelfLife) {
    add('Vida útil', shelfLife, 'expiry');
  }
  if (rubro === CANONICAL_BUSINESS_TYPES.VERDULERIA_FRUTERIA
      && presentation.canDisplayExpiry && isTracked && shelfLife && recommendedDateLabel) {
    add('Consumo recomendado', recommendedDateLabel, 'expiry');
  }

  return rows;
};
