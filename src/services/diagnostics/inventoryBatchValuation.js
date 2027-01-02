import { getPharmacyClassification } from '../../utils/pharmacyClassification';
import { readPharmacyLotCost } from '../inventory/pharmacyCostAuthority';

const hasValue = (value) => value !== null && value !== undefined && value !== '';
const finiteNonNegative = (value) => {
  if (!hasValue(value) || (typeof value === 'string' && !value.trim())) return null;
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
};

const activeBatch = (batch = {}) => batch.isActive !== false
  && String(batch.status || '').toLowerCase() !== 'archived'
  && !batch.deletedAt && !batch.deleted_at;

const batchProductId = (batch = {}) => batch.productId || batch.product_id;

const costForBatch = (batch, pharmacy) => pharmacy
  ? readPharmacyLotCost(batch)
  : finiteNonNegative(batch.cost ?? batch.unitCost ?? batch.unit_cost);

/**
 * Values a batch-managed product from the active lot evidence. The parent
 * catalog cost is deliberately not a fallback because it can describe the
 * historical weighted reference after its constituent lots have changed.
 */
export const resolveAvailableBatchValuation = ({ product = {}, batches = [] } = {}) => {
  const productId = product.id || product.productId || product.product_id;
  const rawStock = product.stock ?? product.currentStock ?? product.current_stock;
  const stock = finiteNonNegative(rawStock);
  if (!productId || stock === null) return { status: 'incomplete', value: null, reason: 'product_stock_unavailable' };

  const candidates = (Array.isArray(batches) ? batches : [])
    .filter((batch) => batch && String(batchProductId(batch) || '') === String(productId) && activeBatch(batch));
  const byIdentity = new Map();
  candidates.forEach((batch, index) => {
    const identity = batch.id ?? batch.batchId ?? batch.batch_id ?? `anonymous:${index}`;
    if (!byIdentity.has(String(identity))) byIdentity.set(String(identity), batch);
  });
  const activeBatches = [...byIdentity.values()];

  if (activeBatches.length === 0) {
    return stock === 0
      ? { status: 'complete', value: 0, availableStock: 0, source: 'active_batches' }
      : { status: 'incomplete', value: null, reason: 'active_batches_missing' };
  }

  const rows = activeBatches.map((batch) => {
    const batchStock = finiteNonNegative(batch.stock ?? batch.currentStock ?? batch.current_stock);
    const hasCommitted = hasValue(batch.committedStock ?? batch.committed_stock);
    const committed = hasCommitted ? finiteNonNegative(batch.committedStock ?? batch.committed_stock) : 0;
    const cost = costForBatch(batch, getPharmacyClassification(product).recorded);
    return { batchStock, committed, hasCommitted, cost };
  });

  if (rows.some((row) => row.batchStock === null || row.committed === null || row.committed > row.batchStock)) {
    return { status: 'incomplete', value: null, reason: 'batch_stock_invalid' };
  }
  const batchStock = rows.reduce((sum, row) => sum + row.batchStock, 0);
  if (Math.abs(batchStock - stock) > 0.000001) {
    return { status: 'incomplete', value: null, reason: 'batch_stock_mismatch' };
  }

  const rawProductCommitted = product.committedStock ?? product.committed_stock;
  if (!hasValue(rawProductCommitted)) {
    return { status: 'incomplete', value: null, reason: 'committed_stock_unavailable' };
  }
  const productCommitted = finiteNonNegative(rawProductCommitted);
  if (productCommitted === null || productCommitted > stock) {
    return { status: 'incomplete', value: null, reason: 'committed_stock_invalid' };
  }

  const anyBatchCommitment = rows.some((row) => row.hasCommitted);
  if (anyBatchCommitment && rows.some((row) => !row.hasCommitted)) {
    return { status: 'incomplete', value: null, reason: 'batch_commitment_incomplete' };
  }
  if (anyBatchCommitment && Math.abs(rows.reduce((sum, row) => sum + row.committed, 0) - productCommitted) > 0.000001) {
    return { status: 'incomplete', value: null, reason: 'batch_commitment_mismatch' };
  }
  if (!anyBatchCommitment && productCommitted > 0) {
    return { status: 'incomplete', value: null, reason: 'batch_commitment_unallocated' };
  }
  if (rows.some((row) => row.batchStock > 0 && row.cost === null)) {
    return { status: 'incomplete', value: null, reason: 'batch_cost_unavailable' };
  }

  const value = rows.reduce((sum, row) => sum + Math.max(row.batchStock - row.committed, 0) * (row.cost || 0), 0);
  return { status: 'complete', value: Number(value.toFixed(4)), availableStock: stock - productCommitted, source: 'active_batches' };
};

export default resolveAvailableBatchValuation;
