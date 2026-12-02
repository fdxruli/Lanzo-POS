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
  const row = id ? laboratories.find(item => item.id === id || item.clientIds?.includes(id)) : null;
  return { ...product, laboratory: row?.name ?? textOf(product), laboratoryId: row?.id ?? id };
}
