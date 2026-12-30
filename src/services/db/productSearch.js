import {
  buildSearchNgrams,
  normalizeProductSearchValue
} from './productSearchIndex';
import {
  createPharmacySearchContext,
  hasPharmacySearchFilters,
  matchesPharmacySearchFilters,
  matchesPharmacySearchQuery
} from '../pharmacy/pharmacyProductSearch';

const DEFAULT_SEARCH_LIMIT = 50;

// Only indexed, exact identifiers. No substring, pharmacy metadata or full-table scan.
// The caller supplies the already scoped tenant table; return no product data.
export const hasExactInactivePosProduct = async (productTable, searchTerm) => {
  const term = normalizeProductSearchValue(searchTerm);
  if (!term) return false;
  for (const [index, field] of [
    ['barcode_normalized', 'barcode'],
    ['sku_normalized', 'sku'],
    ['name_lower', 'name']
  ]) {
    const match = await productTable.where(index).equals(term).filter((product) => (
      Boolean(product?.id)
      && product.isActive === false
      && !product.deletedAt && !product.deletedTimestamp && !product.deleted_at
      && product.productType !== 'ingredient' && product.product_type !== 'ingredient'
      && normalizeProductSearchValue(product[field] ?? product[index]) === term
    )).first();
    if (match) return true;
  }
  return false;
};

const matchesStatus = (product, status) => {
  const isActive = product?.isActive !== false;
  if (status === 'active') return isActive;
  if (status === 'inactive') return !isActive;
  return true;
};

const matchesCategory = (product, categoryFilter) => {
  if (categoryFilter === null || categoryFilter === undefined) return true;

  const productCategoryId = [product?.categoryId, product?.category_id]
    .find((value) => value !== null && value !== undefined && value !== '') ?? null;
  if (categoryFilter?.type === 'uncategorized') return productCategoryId === null;
  return productCategoryId === categoryFilter;
};

const matchesSearchFilters = (product, status, categoryFilter) => (
  matchesStatus(product, status) && matchesCategory(product, categoryFilter)
);

const findSubstringCandidateIds = async (productTable, normalizedTerm) => {
  const ngrams = buildSearchNgrams(normalizedTerm);
  if (ngrams.length === 0) return [];

  const keyGroups = await Promise.all(
    ngrams.map((ngram) =>
      productTable.where('search_ngrams').equals(ngram).primaryKeys()
    )
  );

  keyGroups.sort((left, right) => left.length - right.length);
  if (keyGroups[0].length === 0) return [];

  let candidateIds = new Set(keyGroups[0]);
  for (const keys of keyGroups.slice(1)) {
    const currentKeys = new Set(keys);
    candidateIds = new Set(
      [...candidateIds].filter((primaryKey) => currentKeys.has(primaryKey))
    );
    if (candidateIds.size === 0) break;
  }

  return [...candidateIds];
};

const containsNormalizedTerm = (product, normalizedTerm) => {
  const name = normalizeProductSearchValue(product?.name_lower || product?.name);
  const barcode = normalizeProductSearchValue(
    product?.barcode_normalized || product?.barcode
  );
  const sku = normalizeProductSearchValue(
    product?.sku_normalized || product?.sku
  );

  return name.includes(normalizedTerm)
    || barcode.includes(normalizedTerm)
    || sku.includes(normalizedTerm);
};

/**
 * Indexed candidates are hydrated in bounded groups. Only products accepted by
 * both the synchronous predicate and optional async batch filter use the limit.
 * The batch filter must return a subset of its input, in the same order.
 */
export const searchProductsInTable = async (
  productTable,
  searchTerm,
  status = 'active',
  limit = DEFAULT_SEARCH_LIMIT,
  categoryFilter = null,
  {
    eligible = () => true,
    filterBatch = null,
    pharmacySearch = false,
    pharmacyFilters = null
  } = {}
) => {
  const normalizedTerm = normalizeProductSearchValue(searchTerm);
  let effectivePharmacyFilters = pharmacyFilters;
  if (pharmacySearch && pharmacyFilters?.laboratoryId) {
    // Resolve current aliases and the legacy name at query time, not when the
    // filter was selected. Never fall back to a name for an identified product.
    let laboratoryRecord = null;
    try {
      const { laboratoryRepository } = await import('../pharmacy/laboratoryRepository');
      laboratoryRecord = await laboratoryRepository.getById(pharmacyFilters.laboratoryId);
    } catch {
      // Exact ID filtering remains available when the catalog is unavailable.
    }
    effectivePharmacyFilters = { ...pharmacyFilters, laboratoryRecord };
  }
  const hasPharmacyFilters = pharmacySearch && hasPharmacySearchFilters(effectivePharmacyFilters);
  if ((!normalizedTerm && !hasPharmacyFilters) || limit <= 0) return [];

  const matchesBase = (product) => product
    && matchesSearchFilters(product, status, categoryFilter)
    && eligible(product);
  const results = [];
  const visited = new Set();
  let pharmacySearchContext = { queryTokens: [], ingredientGroups: [] };
  const matchesProductFilters = (product) => matchesBase(product)
    && (!pharmacySearch || matchesPharmacySearchFilters(product, effectivePharmacyFilters));
  // A literal commercial name is not evidence of an ingredient association.
  const matchesExactName = (product) => Boolean(normalizedTerm)
    && normalizeProductSearchValue(product?.name) === normalizedTerm;
  const matchesPharmacyText = (product) => matchesExactName(product)
    || matchesPharmacySearchQuery(product, pharmacySearchContext);
  const matchesCandidate = (product, exactCode = false) => {
    if (exactCode) return effectivePharmacyFilters?.laboratoryId && pharmacySearch ? matchesProductFilters(product) : matchesBase(product);
    if (!matchesProductFilters(product)) return false;
    return !pharmacySearch || !normalizedTerm || matchesPharmacyText(product);
  };
  const accept = async (products, { exactCode = false } = {}) => {
    const candidates = products.filter((product) => {
      if (!product || visited.has(product.id)) return false;
      visited.add(product.id);
      return matchesCandidate(product, exactCode);
    });
    if (!candidates.length) return;
    const accepted = filterBatch ? await filterBatch(candidates) : candidates;
    results.push(...accepted.slice(0, limit - results.length));
  };

  // Preserve scanner/exact-code priority, but an excluded exact match must
  // not hide other eligible matches in the remaining index routes.
  if (normalizedTerm) {
    for (const index of ['barcode_normalized', 'sku_normalized']) {
      const exact = await productTable.where(index).equals(normalizedTerm).filter(matchesBase).toArray();
      for (let offset = 0; offset < exact.length; offset += DEFAULT_SEARCH_LIMIT) {
        await accept(exact.slice(offset, offset + DEFAULT_SEARCH_LIMIT), { exactCode: true });
        if (results.length) return results.slice(0, 1);
      }
    }

    if (pharmacySearch) {
      // Keep exact scanner codes first. Name matches bypass only inferred
      // ingredient groups, never status/category/pharmacy/async eligibility.
      const exactNames = productTable.where('name_lower').equals(normalizedTerm)
        .filter((product) => matchesExactName(product) && matchesProductFilters(product));
      if (filterBatch) {
        const ids = [...new Set(await exactNames.primaryKeys())];
        for (let offset = 0; offset < ids.length && results.length < limit; offset += DEFAULT_SEARCH_LIMIT) {
          const products = await productTable.bulkGet(ids.slice(offset, offset + DEFAULT_SEARCH_LIMIT));
          await accept(products.filter(matchesExactName));
        }
      } else {
        await accept(await exactNames.distinct().limit(limit).toArray());
      }
      if (results.length >= limit) return results;
      pharmacySearchContext = await createPharmacySearchContext(searchTerm);
    }
  }

  const consumeIds = async (ids, substring = false) => {
    const unseenIds = [...new Set(ids)].filter((id) => !visited.has(id));
    for (let offset = 0; offset < unseenIds.length && results.length < limit; offset += DEFAULT_SEARCH_LIMIT) {
      const products = await productTable.bulkGet(unseenIds.slice(offset, offset + DEFAULT_SEARCH_LIMIT));
      await accept(products.filter((product) => {
        if (!product) return false;
        if (substring) {
          return pharmacySearch
            ? matchesPharmacyText(product)
            : containsNormalizedTerm(product, normalizedTerm);
        }
        return !pharmacySearch || !normalizedTerm || matchesPharmacyText(product);
      }));
    }
  };

  if (normalizedTerm) {
    for (const index of ['name_lower', 'search_tokens', 'barcode_normalized', 'sku_normalized']) {
      const collection = productTable.where(index).startsWith(normalizedTerm);
      if (filterBatch) {
        // Key-only indexed traversal avoids materializing all matching rows while
        // async eligibility is resolved in bounded, deduplicated batches below.
        await consumeIds(await collection.primaryKeys());
      } else {
        await accept(await collection
          .distinct()
          .filter((product) => !visited.has(product.id) && matchesProductFilters(product)
            && (!pharmacySearch || matchesPharmacyText(product)))
          .limit(limit - results.length)
          .toArray());
      }
      if (results.length >= limit) return results;
    }

    if (normalizedTerm.length >= 3) {
      await consumeIds(await findSubstringCandidateIds(productTable, normalizedTerm), true);
    }
  }

  // F01/F02 metadata already lives in the tenant's product rows, while older
  // Dexie rows have no pharmacy search terms in their derived index. Search the
  // same authorized table in read-only mode; no schema change or data rewrite.
  if (pharmacySearch && results.length < limit) {
    const pharmacyMatches = await productTable.filter((product) => (
      !visited.has(product?.id)
      && matchesProductFilters(product)
      && matchesPharmacyText(product)
    )).toArray();
    await accept(pharmacyMatches);
  }

  return results;
};
