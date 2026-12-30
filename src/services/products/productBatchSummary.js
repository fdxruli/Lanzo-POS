import { EXPIRY_DAYS_THRESHOLD } from '../db/utils';
import { getBatchExpiryStatus } from '../../utils/dateUtils';
import {
  getAvailableBatchStock,
  getBatchExpiryValue,
  getDaysUntilBatchExpiry,
  isBatchActiveForFefo
} from './fefoUtils';
import { isBatchArchived } from './batchStatus';
import { getDirectExpiryValue, productUsesBatchManagement } from './productMenuEligibility';

const isUsableExpiry = (value, now) => ['expired', 'expires_today', 'valid'].includes(
  getBatchExpiryStatus({ expiryDate: value }, now)
);

export const getProductBatchSummary = (batches = [], now = new Date()) => {
  const activeBatches = (Array.isArray(batches) ? batches : []).filter(isBatchActiveForFefo);
  const hasValidPhysicalStock = (batch) => {
    const raw = batch?.stock ?? batch?.quantity;
    return raw !== null && raw !== undefined && raw !== ''
      && Number.isFinite(Number(raw)) && Number(raw) >= 0;
  };
  const archivedBatchCount = (Array.isArray(batches) ? batches : []).filter(isBatchArchived).length;
  const availableBatchCount = activeBatches.filter((batch) => (
    hasValidPhysicalStock(batch) && getAvailableBatchStock(batch) > 0
  )).length;
  const exhaustedBatchCount = activeBatches.filter((batch) => (
    hasValidPhysicalStock(batch)
    && Number(batch?.stock ?? batch?.quantity) <= 0
    && getAvailableBatchStock(batch) <= 0
  )).length;
  const committedBatchCount = activeBatches.filter((batch) => (
    hasValidPhysicalStock(batch)
    && Number(batch?.committedStock ?? batch?.committed_stock ?? 0) > 0
  )).length;
  const pendingVerificationBatchCount = activeBatches.filter((batch) => (
    !hasValidPhysicalStock(batch)
    || batch?.syncStatus === 'pending'
    || batch?.syncStatus === 'conflict'
    || Boolean(batch?.pendingOperationId)
    || batch?.deletionPending === true
  )).length;
  const variantBatches = activeBatches.filter((batch) => (
    String(batch?.attributes?.talla ?? '').trim()
    || String(batch?.attributes?.color ?? '').trim()
  ));
  const completeVariantBatches = variantBatches.filter((batch) => (
    String(batch?.attributes?.talla ?? '').trim()
    && String(batch?.attributes?.color ?? '').trim()
  ));
  const partialVariantBatches = variantBatches.filter((batch) => (
    Boolean(String(batch?.attributes?.talla ?? '').trim())
    !== Boolean(String(batch?.attributes?.color ?? '').trim())
  ));
  const variantSizes = [...new Set(variantBatches.map((batch) => String(batch.attributes.talla ?? '').trim()).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right));
  const variantColors = [...new Set(variantBatches.map((batch) => String(batch.attributes.color ?? '').trim()).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right));
  const nearestBatch = activeBatches
    .filter((batch) => isUsableExpiry(getBatchExpiryValue(batch), now))
    .sort((left, right) => String(getBatchExpiryValue(left)).localeCompare(String(getBatchExpiryValue(right))))[0] || null;
  const nearestExpiryDate = nearestBatch ? getBatchExpiryValue(nearestBatch) : null;
  const expiredBatchCount = activeBatches.filter((batch) => (
    getAvailableBatchStock(batch) > 0
    && getBatchExpiryStatus({ expiryDate: getBatchExpiryValue(batch) }, now) === 'expired'
  )).length;
  const currentBatchCount = activeBatches.filter((batch) => {
    if (getAvailableBatchStock(batch) <= 0) return false;
    return ['valid', 'expires_today'].includes(
      getBatchExpiryStatus({ expiryDate: getBatchExpiryValue(batch) }, now)
    );
  }).length;

  return {
    activeBatchCount: activeBatches.length,
    availableBatchCount,
    currentBatchCount,
    expiredBatchCount,
    exhaustedBatchCount,
    archivedBatchCount,
    committedBatchCount,
    pendingVerificationBatchCount,
    variantCount: completeVariantBatches.length,
    completeVariantCount: completeVariantBatches.length,
    partialVariantCount: partialVariantBatches.length,
    variantRecordCount: variantBatches.length,
    variantSizes,
    variantColors,
    nearestExpiryDate,
    nextExpiryDate: nearestExpiryDate,
    nearestAlertTargetDate: nearestBatch?.alertTargetDate ?? nearestBatch?.alert_target_date ?? null,
    manufacturerBatchId: nearestBatch?.manufacturerBatchId ?? nearestBatch?.manufacturer_batch_id ?? null,
    supplier: nearestBatch?.supplier ?? null,
    batchId: nearestBatch?.id ?? nearestBatch?.batchId ?? null,
    expiryStatus: nearestExpiryDate ? getBatchExpiryStatus({ expiryDate: nearestExpiryDate }, now) : 'missing',
    daysUntilExpiry: nearestBatch ? getDaysUntilBatchExpiry(nearestBatch, now) : null
  };
};

export const getProductBatchSummaryMap = (batches = [], now = new Date()) => {
  const grouped = new Map();
  (Array.isArray(batches) ? batches : []).forEach((batch) => {
    const productId = batch?.productId ?? batch?.product_id;
    if (!productId) return;
    const productBatches = grouped.get(productId) || [];
    productBatches.push(batch);
    grouped.set(productId, productBatches);
  });
  return new Map([...grouped].map(([productId, productBatches]) => [productId, getProductBatchSummary(productBatches, now)]));
};

export const getProductCardExpiryState = (product = {}, batchSummary = null, now = new Date()) => {
  const hasBatchAuthority = productUsesBatchManagement(product)
    || Number(batchSummary?.activeBatchCount || 0) > 0;
  const expiryDate = hasBatchAuthority
    ? (batchSummary?.nearestExpiryDate || null)
    : getDirectExpiryValue(product);
  const status = expiryDate ? getBatchExpiryStatus({ expiryDate }, now) : 'missing';
  const daysUntilExpiry = expiryDate ? getDaysUntilBatchExpiry({ expiryDate }, now) : null;
  const isNearingExpiry = ['valid', 'expires_today'].includes(status)
    && Number.isFinite(daysUntilExpiry)
    && daysUntilExpiry <= EXPIRY_DAYS_THRESHOLD;

  return { expiryDate, status, daysUntilExpiry, isExpired: status === 'expired', isNearingExpiry };
};

export const formatShelfLife = (value, unit) => {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const labels = {
    days: amount === 1 ? 'día' : 'días',
    weeks: amount === 1 ? 'semana' : 'semanas',
    months: amount === 1 ? 'mes' : 'meses'
  };
  return `${amount} ${labels[unit] || labels.days}`;
};
