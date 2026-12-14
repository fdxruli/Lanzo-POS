import { CANONICAL_BUSINESS_TYPES, resolveBusinessType, resolveBusinessTypes } from '../../utils/businessType';
import { getPharmacyClassification } from '../../utils/pharmacyClassification';

export const UNKNOWN_PRODUCT_RUBRO = '__unknown_product_rubro__';

const policy = (capabilities, batchGroup) => Object.freeze({
  capabilities: Object.freeze(capabilities),
  batchGroup
});

/** Canonical, product-scoped operational rules shared by forms, batches and consumers. */
export const PRODUCT_RUBRO_POLICY = Object.freeze({
  [CANONICAL_BUSINESS_TYPES.ABARROTES]: policy(
    ['bulk', 'wholesale', 'suppliers', 'minmax', 'expiry', 'lots'], 'retail'
  ),
  [CANONICAL_BUSINESS_TYPES.FARMACIA]: policy(
    ['lots', 'expiry', 'lab_fields', 'suppliers'], 'pharmacy'
  ),
  [CANONICAL_BUSINESS_TYPES.FOOD_SERVICE]: policy(
    ['recipes', 'modifiers', 'waste', 'kds', 'tables', 'expiry', 'lots', 'preparation_stations'], 'restaurant'
  ),
  [CANONICAL_BUSINESS_TYPES.HARDWARE]: policy(
    ['lots', 'sku', 'suppliers', 'minmax', 'wholesale', 'bulk', 'expiry'], 'retail'
  ),
  [CANONICAL_BUSINESS_TYPES.APPAREL]: policy(
    ['variants', 'sku', 'suppliers', 'layaway'], 'retail'
  ),
  [CANONICAL_BUSINESS_TYPES.VERDULERIA_FRUTERIA]: policy(
    ['bulk', 'expiry', 'waste', 'daily_pricing', 'lots'], 'fruteria'
  ),
  [CANONICAL_BUSINESS_TYPES.OTRO]: policy(
    ['bulk', 'expiry', 'lots', 'suppliers'], 'retail'
  )
});

export const resolveProductDomainRubro = (value) => resolveBusinessType(value);

export const isKnownProductDomainRubro = (value) => {
  const resolution = resolveBusinessType(value);
  return resolution.status === 'known' || resolution.status === 'explicit_other';
};

export const getPersistedProductRubro = (product) => {
  const source = product && typeof product === 'object' ? product : {};
  return source.rubroContext
    ?? source.rubro_context
    ?? source.metadata?.rubro_context
    ?? source.metadata?.rubroContext
    ?? null;
};

const productRubroFields = (product) => {
  const source = product && typeof product === 'object' ? product : {};
  return [
    source.rubroContext,
    source.rubro_context,
    source.metadata?.rubro_context,
    source.metadata?.rubroContext
  ].filter((value) => typeof value === 'string' && value.trim());
};

const hasHistoricalApparelVariantEvidence = (product) => {
  const source = product && typeof product === 'object' ? product : {};
  const isVariantParent = source.hasVariants === true
    || source.configuration?.hasVariants === true
    || source.configuration?.type === 'variant_parent'
    || source.configurationType === 'variant_parent'
    || source.configuration_type === 'variant_parent';
  if (!isVariantParent) return false;
  const variants = [
    ...(Array.isArray(source.quickVariants) ? source.quickVariants : []),
    ...(Array.isArray(source.activeBatches) ? source.activeBatches : []),
    ...(Array.isArray(source.batches) ? source.batches : [])
  ];
  return variants.some((variant) => {
    const attributes = variant?.attributes || variant || {};
    return Boolean(String(attributes.talla ?? attributes.size ?? '').trim());
  });
};

/**
 * Resolve operational rules from product evidence, never from the current
 * tenant rubric union. Strong historical pharmacy/apparel evidence keeps its
 * safety fields visible even if the stored discriminator is absent or stale.
 */
export const resolveEffectiveProductRubro = (product = {}) => {
  const source = product && typeof product === 'object' ? product : {};
  const persisted = productRubroFields(source).map((rawValue) => ({
    rawValue,
    resolution: resolveBusinessType(rawValue)
  }));
  const persistedValues = [...new Set(persisted.map(({ resolution }) => resolution.value).filter(Boolean))];
  const persistedUnknown = persisted.some(({ resolution }) => resolution.status === 'unknown');
  const pharmacy = getPharmacyClassification(source);
  const pharmacyEvidence = pharmacy.recorded
    || source.requiresPrescription === true
    || source.requires_prescription === true
    || ['controlled', 'antibiotic', 'prescription'].includes(
      String(source.prescriptionType ?? source.prescription_type ?? '').toLowerCase()
    );
  const apparelEvidence = hasHistoricalApparelVariantEvidence(source);
  const safetyRubro = pharmacyEvidence
    ? CANONICAL_BUSINESS_TYPES.FARMACIA
    : (apparelEvidence ? CANONICAL_BUSINESS_TYPES.APPAREL : null);

  if (safetyRubro) {
    return Object.freeze({
      status: safetyRubro === CANONICAL_BUSINESS_TYPES.OTRO ? 'explicit_other' : 'known',
      value: safetyRubro,
      rawValue: persisted[0]?.rawValue ?? null,
      source: pharmacyEvidence ? 'pharmacy_evidence' : 'apparel_variant_evidence',
      persistedValue: persistedValues.length === 1 ? persistedValues[0] : null,
      evidenceConflict: persistedValues.some((value) => value !== safetyRubro) || persistedUnknown
    });
  }

  if (persistedUnknown || persistedValues.length > 1) {
    return Object.freeze({
      status: 'unknown', value: null, rawValue: persisted[0]?.rawValue ?? null,
      source: 'persisted_conflict', persistedValues
    });
  }
  if (persistedValues.length === 1) {
    const value = persistedValues[0];
    return Object.freeze({
      status: value === CANONICAL_BUSINESS_TYPES.OTRO ? 'explicit_other' : 'known',
      value,
      rawValue: persisted[0]?.rawValue ?? null,
      source: 'persisted'
    });
  }
  return Object.freeze({ status: 'missing', value: null, rawValue: null, source: 'missing' });
};

/** Existing records use their own evidence; creation uses the selected business rubric. */
export const resolveProductFormRubro = ({ activeRubro, productToEdit } = {}) => (
  productToEdit?.id
    ? resolveEffectiveProductRubro(productToEdit)
    : resolveProductDomainRubro(activeRubro)
);

export const resolveProductDomainRubros = (value) => resolveBusinessTypes(value)
  .filter(({ status }) => status === 'known' || status === 'explicit_other')
  .map(({ value: rubro }) => rubro);

export const getProductRubroPolicy = (value) => {
  const resolved = resolveProductDomainRubro(value);
  return resolved.value ? PRODUCT_RUBRO_POLICY[resolved.value] || null : null;
};

export const getProductRubroCapabilities = (value) => (
  getProductRubroPolicy(value)?.capabilities || Object.freeze([])
);

export const resolveProductBatchGroup = (value) => (
  getProductRubroPolicy(value)?.batchGroup || 'unknown'
);
