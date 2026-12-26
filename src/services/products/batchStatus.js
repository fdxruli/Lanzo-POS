import { getBatchExpiryStatus } from '../../utils/dateUtils';

const ARCHIVED_STATUSES = new Set(['archived', 'deleted', 'removed', 'expired']);

export const isBatchArchived = (batch = {}) => {
  batch = batch || {};
  const status = String(batch.status || '').trim().toLowerCase();
  const hasArchiveMarker = Boolean(
    batch.isArchived === true
    || batch.deletedAt
    || batch.deleted_at
    || batch.archivedAt
    || batch.archived_at
    || batch.isDeleted === true
    || batch.is_deleted === true
    || ARCHIVED_STATUSES.has(status)
  );

  if (hasArchiveMarker) return true;

  // An exhausted or identity-only lot can be inactive without being archived.
  // Fail closed when an inactive record has contradictory or unknown stock.
  const hasStock = batch.stock !== null && batch.stock !== undefined && batch.stock !== '';
  const stock = hasStock ? Number(batch.stock) : Number.NaN;
  const inactive = batch.isActive === false || status === 'inactive';
  return inactive && (!Number.isFinite(stock) || stock !== 0);
};

export const isSellablePharmacyBatch = (batch, product, now, businessTimeZone = null) => {
  if (batch?.isActive !== true || isBatchArchived(batch) || batch.trackStock === false) return false;
  const expiryStatus = getBatchExpiryStatus(batch, now, businessTimeZone);
  const mode = product.expirationMode ?? product.expiration_mode;
  return expiryStatus === 'valid' || expiryStatus === 'expires_today'
    || (expiryStatus === 'missing' && mode !== 'STRICT');
};

// An empty identity can receive stock even when the manager disabled tracking.
// Older local records may omit status and committedStock.
export const isPharmacyReceiptDestination = (batch) => {
  if (!batch || isBatchArchived(batch)) return false;
  const { stock, status, isActive, committedStock = batch.committed_stock ?? 0 } = batch;
  if (![stock, committedStock].every((value) =>
    (typeof value === 'number' || (typeof value === 'string' && value.trim()))
    && Number.isFinite(Number(value)) && Number(value) >= 0)) return false;
  if (isActive === false) {
    return (status === undefined || status === 'inactive')
      && Number(stock) === 0 && Number(committedStock) === 0
      && (batch.activeStockStatus === undefined || batch.activeStockStatus === 0);
  }
  return isActive === true && (status === undefined || status === 'active') && batch.trackStock !== false
    && Number(committedStock) <= Number(stock);
};

export const manufacturerKey = (value) => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

export const isCurrentReceiptDate = (batch, zone, now = new Date()) =>
  ['valid', 'expires_today'].includes(getBatchExpiryStatus(batch, now, zone));

export const strictTracked = (product) => product?.expirationMode === 'STRICT'
  && product.trackStock !== false && product.batchManagement?.enabled === true;
