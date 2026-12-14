export const getInventoryReceiptProvenanceLabel = (item, { cloud = false } = {}) => {
  if (item?.rejectionCode) return 'Rechazada';
  if (item?.syncDisposition === 'local_only') return 'Guardado local';

  const projectionPending = item?.localReconciliationPending === true
    || item?.localProjectionStatus === 'reconciliation_pending';
  if (projectionPending) {
    return item?.cloudConfirmed === true || (item?.syncDisposition === 'cloud_authoritative' && item?.synced === true)
      ? 'Confirmada en Cloud · proyección local pendiente de conciliación'
      : 'Proyección local pendiente de conciliación';
  }

  if (cloud || (item?.syncDisposition === 'cloud_authoritative' && item?.synced === true)) {
    return 'Confirmada en Cloud';
  }
  if (!item?.synced && ['cloud_authoritative', 'actor_bound'].includes(item?.syncDisposition)) {
    return 'Operación Cloud pendiente';
  }
  return 'Procedencia histórica indeterminada';
};
