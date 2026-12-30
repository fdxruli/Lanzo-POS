import {
  getAvailableBatchStock,
  getBatchExpiryValue,
  getFefoExpiryBadge,
  getRecommendedFefoBatch,
  isBatchActiveForFefo,
  isBatchExpiredForSale
} from './fefoUtils';
import { getBatchExpiryStatus } from '../../utils/dateUtils';

export const STRICT_EXPIRY_NO_CURRENT_BATCH_MESSAGE = 'Este producto no tiene lote vigente disponible. Revisa Caducidad/Merma antes de venderlo.';
export const STRICT_EXPIRY_NO_CURRENT_BATCH_LABEL = 'Sin lote vigente';
export const STRICT_EXPIRY_NO_CURRENT_BATCH_EMPTY_MESSAGE = 'No hay lotes vigentes disponibles.';

export const isStrictExpiryBatchManagedProduct = (product) => {
  const expirationMode = product?.expirationMode ?? product?.expiration_mode ?? 'NONE';
  return expirationMode === 'STRICT' && product?.batchManagement?.enabled === true;
};

export const hasAvailableBatchStock = (batch) => (
  isBatchActiveForFefo(batch) && getAvailableBatchStock(batch) > 0
);

export const getStrictExpirySaleGuard = ({
  product,
  batches = [],
  now = new Date(),
  businessTimeZone = null
} = {}) => {
  if (!isStrictExpiryBatchManagedProduct(product)) {
    return {
      blocked: false,
      reason: 'not_strict_batch_product',
      message: null,
      label: null,
      recommendedBatch: null,
      availableCurrentStock: 0,
      expiredAvailableStock: 0,
      totalAvailableBatchStock: 0
    };
  }

  const batchList = Array.isArray(batches) ? batches : [];
  const availableBatches = batchList.filter(hasAvailableBatchStock);
  const recommendedBatch = getRecommendedFefoBatch(availableBatches, product, { now, businessTimeZone });

  const availableCurrentStock = availableBatches.reduce((sum, batch) => (
    ['valid', 'expires_today'].includes(getBatchExpiryStatus(
      { expiryDate: getBatchExpiryValue(batch) }, now, businessTimeZone
    ))
      ? sum + getAvailableBatchStock(batch)
      : sum
  ), 0);

  const expiredAvailableStock = availableBatches.reduce((sum, batch) => (
    isBatchExpiredForSale(batch, product, now, businessTimeZone) ? sum + getAvailableBatchStock(batch) : sum
  ), 0);

  const totalAvailableBatchStock = availableBatches.reduce((sum, batch) => (
    sum + getAvailableBatchStock(batch)
  ), 0);

  const blocked = !recommendedBatch;

  return {
    blocked,
    reason: blocked ? 'strict_without_current_batch' : 'strict_with_current_batch',
    message: blocked ? STRICT_EXPIRY_NO_CURRENT_BATCH_MESSAGE : null,
    label: blocked ? STRICT_EXPIRY_NO_CURRENT_BATCH_LABEL : null,
    recommendedBatch,
    availableCurrentStock,
    expiredAvailableStock,
    totalAvailableBatchStock
  };
};

export const resolveStrictExpiryPresentation = ({
  guard,
  batchSummaryState = null,
  batchRecordCount,
  verificationPending = false,
  isLowStock = false,
  now = new Date(),
  businessTimeZone = null
} = {}) => {
  const noBatchRecords = Number.isFinite(Number(batchRecordCount)) && Number(batchRecordCount) === 0;
  const pending = (batchSummaryState !== null && batchSummaryState !== 'loaded')
    || !guard || ['loading', 'load_error'].includes(guard.reason) || verificationPending;
  const current = Number(guard?.availableCurrentStock || 0);
  const expired = Number(guard?.expiredAvailableStock || 0);
  const blocked = !pending && guard?.blocked === true;
  const availabilityLabel = `${current} vigentes para venta${expired > 0 ? ` · ${expired} vencidas` : ''}`;
  const noLotsLabel = 'Sin lotes registrados · existencia por verificar';
  const alertLabel = pending
    ? noBatchRecords ? noLotsLabel : 'Existencias por verificar'
    : blocked
      ? noBatchRecords ? noLotsLabel
        : expired > 0 ? `Sin lote vigente · ${expired} vencidas`
          : Number(guard?.totalAvailableBatchStock || 0) === 0
            ? 'Sin existencia disponible en lotes activos'
            : 'Sin lote vigente · revisa lote y caducidad'
      : expired > 0 ? availabilityLabel : null;
  const badge = getFefoExpiryBadge(guard?.recommendedBatch, now, businessTimeZone);

  return {
    alertLabel,
    statusLabel: pending || blocked || noBatchRecords ? alertLabel : availabilityLabel,
    tone: pending || noBatchRecords ? 'warning' : blocked ? 'danger' : expired > 0 ? 'warning' : 'neutral',
    metricsLabel: pending || noBatchRecords
      ? noBatchRecords ? 'Lotes requeridos sin registro · existencia por verificar' : 'Existencias de lotes por verificar'
      : `Vigentes para venta ${current} · vencidas ${expired}`,
    noBatchRecords,
    verificationPending: pending,
    blocked,
    hasExpired: !pending && expired > 0,
    nearExpiryLabel: badge?.tone === 'warning' ? badge.label.replace(/^Vence/, 'Caduca') : null,
    lowStockLabel: isLowStock ? 'Stock bajo' : null
  };
};

export const getStrictExpirySelectableBatches = ({
  product,
  batches = [],
  now = new Date(),
  businessTimeZone = null
} = {}) => {
  const batchList = Array.isArray(batches) ? batches : [];
  if (!isStrictExpiryBatchManagedProduct(product)) return batchList;
  return batchList.filter((batch) => !isBatchExpiredForSale(batch, product, now, businessTimeZone));
};
