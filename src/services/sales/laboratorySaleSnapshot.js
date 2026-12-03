const text = (value) => String(value ?? '').trim();

const productIdOf = (item = {}) => text(item.parentId || item.productId || item.product_id || item.id);

export const snapshotSaleItemsWithLaboratory = (items = [], productsById = new Map(), laboratories = []) => {
  const laboratoriesById = new Map();
  for (const laboratory of laboratories || []) {
    for (const id of [laboratory?.id, ...(laboratory?.clientIds || [])]) {
      if (id) laboratoriesById.set(String(id), laboratory);
    }
  }

  return (Array.isArray(items) ? items : []).map((item) => {
    const product = productsById.get(productIdOf(item)) || item;
    const laboratoryId = text(product.laboratoryId || product.laboratory_id);
    const laboratory = laboratoryId ? laboratoriesById.get(laboratoryId) : null;
    const legacyName = text(product.laboratory || product.laboratorio);
    const name = laboratory?.name || legacyName;
    const source = laboratory?.name
      ? 'canonical_catalog'
      : (laboratoryId ? 'catalog_identity_name_unresolved' : (legacyName ? 'legacy_text' : 'unknown'));

    return {
      ...item,
      laboratoryIdSnapshot: laboratoryId || null,
      laboratoryNameSnapshot: name || null,
      laboratorySnapshotSource: source
    };
  });
};

export const laboratorySnapshotForReport = (record = {}) => {
  const id = text(record.laboratoryIdSnapshot ?? record.laboratory_id_snapshot
    ?? record.laboratoryId ?? record.laboratory_id);
  const name = text(record.laboratoryNameSnapshot ?? record.laboratory_name_snapshot
    ?? record.laboratoryName ?? record.laboratory_name);
  const source = text(record.laboratorySnapshotSource ?? record.laboratory_snapshot_source
    ?? record.laboratorySource ?? record.laboratory_source)
    || (id || name ? 'operation_snapshot' : 'unknown');
  return { id: id || null, name: name || null, source };
};
