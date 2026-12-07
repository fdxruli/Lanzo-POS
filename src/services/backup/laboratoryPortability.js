import { normalizeLaboratoryNameKey } from '../pharmacy/laboratoryCatalog.js';

const textOf = product => product?.laboratory ?? product?.laboratorio ?? '';
const idOf = product => product?.laboratoryId || product?.laboratory_id || null;
const fail = code => { throw new Error(code); };

// These rows belong to a validated same-tenant backup, not to a transferable
// cross-tenant catalog package. Only a physical database alias is rebound.
export function prepareRestoredLaboratories({
  rows = [], products = [], deletedProducts = [], sourceDatabaseName,
  targetDatabaseName, idFactory = () => 'lab-local-' + crypto.randomUUID()
}) {
  const catalog = rows.map(row => ({
    ...row,
    businessKey: row.businessKey === sourceDatabaseName ? targetDatabaseName : row.businessKey
  }));
  const byId = new Map();
  const byScopeKey = new Set();
  const byKey = new Map();
  const index = row => {
    const key = normalizeLaboratoryNameKey(row.name);
    if (!row.id || !key || row.nameKey !== key || !row.businessKey) fail('BACKUP_LABORATORY_INVALID');
    const scopeKey = JSON.stringify([row.businessKey, key]);
    if (byScopeKey.has(scopeKey)) fail('BACKUP_LABORATORY_DUPLICATE');
    byScopeKey.add(scopeKey);
    for (const id of [row.id, ...(row.clientIds || [])]) {
      if (byId.has(id) && byId.get(id) !== row) fail('BACKUP_LABORATORY_ID_AMBIGUOUS');
      byId.set(id, row);
    }
    const matches = byKey.get(key) || [];
    matches.push(row);
    byKey.set(key, matches);
  };
  catalog.forEach(index);
  let created = 0;
  const link = product => {
    const previousId = idOf(product);
    if (previousId) {
      const laboratory = byId.get(previousId);
      if (!laboratory) fail('BACKUP_LABORATORY_REFERENCE_MISSING:' + previousId);
      return { ...product, laboratoryId: laboratory.id, ...(Object.hasOwn(product, 'laboratory_id') ? { laboratory_id: laboratory.id } : {}) };
    }
    const name = textOf(product);
    const key = normalizeLaboratoryNameKey(name);
    if (!key) return product;
    const matches = byKey.get(key) || [];
    if (matches.length > 1) fail('BACKUP_LABORATORY_NAME_AMBIGUOUS:' + key);
    let laboratory = matches[0];
    if (!laboratory) {
      const now = new Date().toISOString();
      laboratory = { id: idFactory(key), businessKey: targetDatabaseName, name, nameKey: key,
        isActive: true, createdAt: product.createdAt || now, updatedAt: now, syncStatus: 'local' };
      index(laboratory);
      catalog.push(laboratory);
      created++;
    }
    return { ...product, laboratoryId: laboratory.id };
  };
  const linkedProducts = products.map(link);
  const linkedDeleted = deletedProducts.map(link);
  return { rows: catalog, products: linkedProducts, deletedProducts: linkedDeleted, created };
}

// CSV is a consultation/export format: do not emit tenant keys, sync metadata,
// or other private catalog internals in the standalone laboratory table.
export function laboratoryCsvRow(row) {
  return { id: row.id, name: row.name, nameKey: row.nameKey, isActive: row.isActive !== false,
    createdAt: row.createdAt || null, updatedAt: row.updatedAt || null };
}

export function productWithLaboratoryCsv(product, laboratories = []) {
  const id = idOf(product);
  const row = id ? laboratories.find(item => String(item.id) === String(id)
    || item.clientIds?.some(alias => String(alias) === String(id))) : null;
  const storedName = String(textOf(product) || '').trim();
  const currentName = String(row?.name || '').trim();
  const result = {
    ...product,
    laboratory: currentName || storedName,
    laboratoryId: row?.id ?? id ?? null,
    laboratoryNameSource: row ? 'current_catalog' : (storedName ? 'legacy_text' : 'unknown')
  };
  if (Object.hasOwn(product || {}, 'laboratory_id')) result.laboratory_id = row?.id ?? id ?? null;
  if (storedName && (!row || storedName !== currentName)) result.laboratoryLegacyName = storedName;
  return result;
}

/**
 * Transfer only master identities. Never reuse an origin identifier or its
 * businessKey, sync version, aliases or pending operations in the destination.
 * A CSV without an origin catalog resolves by its recorded name.
 */
export async function planLaboratoryImports({
  sourceRows = [], products = [], existingRows = [], businessKey,
  idFactory
}) {
  const creates = [];
  const conflicts = [];
  const assignments = new Map();
  const sourceById = new Map();
  const targetByKey = new Map();
  const occupied = new Set();
  const reusedIds = new Set();
  for (const row of existingRows) {
    if (!row?.id) continue;
    occupied.add(row.id);
    const key = normalizeLaboratoryNameKey(row.name);
    const matches = targetByKey.get(key) || [];
    matches.push(row);
    targetByKey.set(key, matches);
  }
  const resolve = async (name, isActive, keyForIssue) => {
    const key = normalizeLaboratoryNameKey(name);
    if (!key || String(name).length > 160) {
      conflicts.push({ key: keyForIssue, code: 'NAME_INVALID' });
      return null;
    }
    const matches = targetByKey.get(key) || [];
    if (matches.length > 1) {
      conflicts.push({ key: keyForIssue, code: 'DESTINATION_NAME_AMBIGUOUS' });
      return null;
    }
    if (matches.length === 1) {
      const row = matches[0];
      if ((row.isActive === false || row.deletedAt) && isActive !== false) {
        conflicts.push({ key: keyForIssue, code: 'DESTINATION_LABORATORY_ARCHIVED' });
        return null;
      }
      if (!creates.includes(row)) reusedIds.add(row.id);
      return row;
    }
    if (!businessKey || typeof idFactory !== 'function') {
      conflicts.push({ key: keyForIssue, code: 'DESTINATION_IDENTITY_REQUIRED' });
      return null;
    }
    const id = await idFactory(key);
    if (!id || occupied.has(id)) {
      conflicts.push({ key: keyForIssue, code: 'DESTINATION_ID_COLLISION' });
      return null;
    }
    const now = new Date().toISOString();
    const row = { id, businessKey, name: String(name).trim(), nameKey: key, isActive: isActive !== false,
      createdAt: now, updatedAt: now, syncStatus: 'local' };
    occupied.add(id);
    targetByKey.set(key, [row]);
    creates.push(row);
    return row;
  };
  for (const row of sourceRows) {
    const key = normalizeLaboratoryNameKey(row?.name);
    if (!row?.id || sourceById.has(row.id) || !key || (row.nameKey && row.nameKey !== key)) {
      conflicts.push({ key: row?.id || null, code: 'SOURCE_LABORATORY_INVALID' });
      continue;
    }
    sourceById.set(row.id, { source: row, target: await resolve(row.name, row.isActive, row.id) });
  }
  for (const { key, source } of products) {
    const sourceId = idOf(source);
    const text = textOf(source);
    let target;
    if (sourceId) {
      const origin = sourceById.get(sourceId);
      if (!origin?.target) {
        conflicts.push({ key, code: 'SOURCE_LABORATORY_REFERENCE_MISSING' });
        continue;
      }
      target = origin.target;
    } else if (normalizeLaboratoryNameKey(text)) {
      target = await resolve(text, true, key);
    } else {
      if (source.csvLaboratoryId) conflicts.push({ key, code: 'CSV_LABORATORY_NAME_REQUIRED' });
      continue;
    }
    if (target) assignments.set(key, { laboratoryId: target.id, laboratory: target.name });
  }
  return { creates, conflicts, assignments, reused: reusedIds.size };
}

export function applyImportedLaboratory(product, assignment) {
  if (!assignment) return product;
  return { ...product, ...assignment, ...(Object.hasOwn(product, 'laboratory_id') ? { laboratory_id: assignment.laboratoryId } : {}) };
}
