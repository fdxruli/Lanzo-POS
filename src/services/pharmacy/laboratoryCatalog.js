// PHARMACY-CATALOG-F02: keep this rule aligned with the SQL migration.
export function normalizeLaboratoryNameKey(value) {
  if (typeof value !== 'string') return '';
  const normalized = value.replace(/\s+/gu, ' ').trim().toLowerCase();
  return normalized.replace(/^(?:laboratorios|laboratorio|lab\.?) (.+)$/u, '$1');
}

// Product identity is authoritative even when its compatibility text is old.
// Name matching is only for legacy products without an ID, using a currently
// resolved tenant-scoped catalog record.
export function matchesLaboratoryIdentity(product, selectedId, laboratoryRecord = null) {
  if (!selectedId) return true;
  const ids = new Set([selectedId]);
  if (laboratoryRecord && (laboratoryRecord.id === selectedId || laboratoryRecord.clientIds?.includes(selectedId))) {
    ids.add(laboratoryRecord.id);
    for (const alias of laboratoryRecord.clientIds || []) ids.add(alias);
  }
  const productId = product?.laboratoryId || product?.laboratory_id;
  if (productId) return ids.has(productId);
  const key = normalizeLaboratoryNameKey(laboratoryRecord?.name);
  return Boolean(key && normalizeLaboratoryNameKey(product?.laboratory || product?.laboratorio) === key);
}

// Claim evidence is durable even when an operation has returned to pending.
// Only a never-attempted, never-claimed message may be remapped in place.
export function canRewriteLaboratoryDependency(operation) {
  return operation?.status === 'pending' && operation.attempts === 0
    && !operation.claimedAt && !operation.claimToken && !operation.lastError;
}
