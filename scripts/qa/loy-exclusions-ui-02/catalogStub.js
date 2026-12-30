const normalize = (value) => String(value || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();

const categories = [
  { id: 'category-pain', name: 'Analgésicos', status: 'active', selectable: true },
  { id: 'category-antibiotic', name: 'Antibióticos', status: 'active', selectable: true }
];
const laboratories = [
  { id: 'laboratory-north', name: 'Laboratorio Norte', status: 'active', selectable: true, matchedAlias: 'Norte Labs' },
  { id: 'laboratory-archived', name: 'Laboratorio Histórico', status: 'archived', selectable: false, matchedAlias: null }
];
const products = Array.from({ length: 62 }, (_, index) => ({
  id: `product-fixture-${String(index).padStart(2, '0')}`,
  name: index === 0 ? 'Paracetamol 500 mg' : `Producto Paracetamol ${String(index).padStart(2, '0')}`,
  status: index === 31 ? 'archived' : 'active',
  selectable: index !== 31,
  barcode: `750000000${String(index).padStart(4, '0')}`,
  sku: `QA-SKU-${index}`,
  presentation: index === 0 ? 'Tabletas 500 mg' : 'Caja de muestra',
  activeSubstance: 'Paracetamol',
  category: { id: 'category-pain', name: 'Analgésicos', status: 'active' },
  laboratory: { id: 'laboratory-north', name: 'Laboratorio Norte', status: 'active' }
}));

const stateForStoredId = (type, id) => {
  if (id === 'legacy-archived-id') return { storedId: id, canonicalId: id, name: 'Producto archivado', status: 'archived', identitySource: 'cloud' };
  if (id === 'legacy-lab-alias') return { storedId: id, canonicalId: 'laboratory-north', name: 'Laboratorio Norte', status: 'active', identitySource: 'verified_local_alias' };
  if (id === 'legacy-pending-local') return { storedId: id, canonicalId: null, name: null, status: 'pending_sync', identitySource: 'unverified' };
  const found = ({ product: products, category: categories, laboratory: laboratories }[type] || []).find((item) => item.id === id);
  return found
    ? { storedId: id, canonicalId: id, name: found.name, status: found.status, identitySource: 'cloud' }
    : { storedId: id, canonicalId: null, name: null, status: 'unknown', identitySource: 'unverified' };
};

export async function resolveLoyaltyExclusions({ idsByType }) {
  return {
    source: 'cloud', verified: true,
    itemsByType: Object.fromEntries(['product', 'category', 'laboratory'].map((type) => [
      type, idsByType[type].map((id) => stateForStoredId(type, id))
    ]))
  };
}

export async function searchLoyaltyExclusionCatalog({ entityType, query = '', cursor = null, pageSize = 25, categoryId = null, laboratoryId = null, status = null }) {
  if (normalize(query) === 'network') {
    throw Object.assign(new Error('simulated network failure'), { code: 'LOYALTY_EXCLUSION_CATALOG_UNAVAILABLE' });
  }
  if (normalize(query) === 'sin-resultados') {
    return { source: 'cloud', verified: true, entityType, items: [], nextCursor: null, cursorReset: false };
  }
  const source = ({ product: products, category: categories, laboratory: laboratories })[entityType] || [];
  const needle = normalize(query);
  const filtered = source.filter((item) => {
    if (status && item.status !== status) return false;
    if (!needle) return true;
    return normalize([item.name, item.barcode, item.sku, item.presentation, item.activeSubstance, item.matchedAlias].join(' ')).includes(needle);
  }).filter((item) => entityType !== 'product'
    || ((!categoryId || item.category.id === categoryId) && (!laboratoryId || item.laboratory.id === laboratoryId)));
  const start = cursor?.position ? Number(cursor.position) : 0;
  const items = filtered.slice(start, start + pageSize);
  const next = start + items.length < filtered.length ? {
    position: start + items.length,
    id: items.at(-1)?.id,
    sortName: normalize(items.at(-1)?.name),
    scope: { entityType, query, categoryId, laboratoryId, status }
  } : null;
  return { source: 'cloud', verified: true, entityType, items, hasMore: Boolean(next), nextCursor: next, cursorReset: false };
}
