import { CANONICAL_BUSINESS_TYPES, resolveBusinessType, resolveBusinessTypes } from '../../utils/businessType';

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
