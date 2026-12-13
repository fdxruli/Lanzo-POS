import {
  resolveProductBatchGroup,
  resolveProductDomainRubro,
  UNKNOWN_PRODUCT_RUBRO
} from '../../../../services/products/productDomainPolicy';

/** A truthy value that makes useFeatureConfig return no business-rubro union. */
export { UNKNOWN_PRODUCT_RUBRO };

/**
 * Resolve an individual product's credited rubric for feature lookup.
 * Missing and unknown values stay unresolved; only an explicit General alias
 * selects the General capability set.
 */
export function resolveFeatureRubroContext(rubroContext) {
  const resolution = resolveProductDomainRubro(rubroContext);
  return resolution.status === 'known' || resolution.status === 'explicit_other'
    ? resolution.value
    : null;
}

/** Map canonical rubros to the batch form's presentation and unit adapters. */
export function resolveBatchRubroGroup(rubroContext) {
  return resolveProductBatchGroup(rubroContext);
}
