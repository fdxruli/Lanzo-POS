export const LOYALTY_EXCLUSION_TYPES = Object.freeze(['product', 'category', 'laboratory']);
export const LOYALTY_EXCLUSION_LIMIT = 500;

export const LOYALTY_EXCLUSION_POLICY_FIELDS = Object.freeze({
  product: 'excluded_product_ids',
  category: 'excluded_category_ids',
  laboratory: 'excluded_laboratory_ids'
});

export const copyStoredExclusionIds = (policy = {}, { strict = false } = {}) => (
  Object.fromEntries(LOYALTY_EXCLUSION_TYPES.map((type) => {
    const field = LOYALTY_EXCLUSION_POLICY_FIELDS[type];
    const value = policy?.[field];
    if (Array.isArray(value) && value.every((id) => typeof id === 'string' && id.trim())) {
      return [field, value.slice()];
    }
    if (strict) {
      throw Object.assign(new Error('LOYALTY_POLICY_EXCLUSIONS_RESPONSE_INVALID'), {
        code: 'LOYALTY_POLICY_EXCLUSIONS_RESPONSE_INVALID'
      });
    }
    return [field, []];
  }))
);

export const validateStoredExclusionIds = (idsByType = {}) => Object.fromEntries(
  LOYALTY_EXCLUSION_TYPES.map((type) => {
    const field = LOYALTY_EXCLUSION_POLICY_FIELDS[type];
    const ids = idsByType?.[type];
    if (!Array.isArray(ids) || ids.length > LOYALTY_EXCLUSION_LIMIT) {
      return [type, {
        valid: false,
        code: 'limit',
        message: `Las exclusiones de ${type === 'product' ? 'productos' : type === 'category' ? 'categorías' : 'laboratorios'} admiten hasta 500 referencias.`
      }];
    }
    if (ids.some((id) => typeof id !== 'string' || !id.trim())) {
      return [type, {
        valid: false,
        code: 'invalid',
        message: `Hay una referencia de ${type === 'product' ? 'productos' : type === 'category' ? 'categorías' : 'laboratorios'} que no es texto válido.`
      }];
    }
    return [type, { valid: true, field, count: ids.length }];
  })
);

export const addVerifiedCloudExclusion = (ids, item, { verified = false } = {}) => {
  if (!verified || !item || typeof item.id !== 'string' || !item.id) {
    return { ok: false, code: 'unverified' };
  }
  if (item.selectable !== true || item.status !== 'active') {
    return { ok: false, code: 'not_selectable' };
  }
  if (!Array.isArray(ids)) return { ok: false, code: 'invalid' };
  if (ids.includes(item.id)) return { ok: false, code: 'duplicate' };
  if (ids.length >= LOYALTY_EXCLUSION_LIMIT) return { ok: false, code: 'limit' };
  return { ok: true, ids: [...ids, item.id] };
};

export const removeExclusionOccurrence = (ids, occurrenceIndex) => {
  if (!Array.isArray(ids) || !Number.isInteger(occurrenceIndex)
      || occurrenceIndex < 0 || occurrenceIndex >= ids.length) return ids;
  return ids.filter((_, index) => index !== occurrenceIndex);
};
