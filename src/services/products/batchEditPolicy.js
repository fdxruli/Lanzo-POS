import { getPharmacyClassification } from '../../utils/pharmacyClassification';
import { extractCalendarDate } from '../../utils/dateUtils';
import { requiresVariant } from './batchCostProjection';
import { manufacturerKey, strictTracked, isBatchArchived, isCurrentReceiptDate } from './batchStatus';

export const batchEditMessages = Object.freeze({
  PHARMACY_EXISTING_BATCH_REQUIRED: 'Ya existe un lote con este código de fabricante. Consulta Lotes / historial y selecciona el lote existente.',
  PHARMACY_ARCHIVED_BATCH_EXISTS: 'Este lote ya está archivado. Revisa Lotes / historial; no se puede reactivar ni duplicar su identidad.',
  PHARMACY_BATCH_IDENTITY_IMMUTABLE: 'La identidad del lote de fabricante no se puede cambiar después de registrarla.',
  PHARMACY_BATCH_STOCK_INCREASE_REQUIRES_DOCUMENTED_RECEIPT: 'El lote se crea con cero unidades. Para aumentar existencias usa la recepción de inventario.',
  PHARMACY_EXPIRED_BATCH: 'No se pueden recibir existencias con caducidad vencida o inválida.',
  BATCH_EXPIRY_CONFLICT: 'Este lote de fabricante ya existe con otra caducidad. Revisa el historial.',
  BATCH_PRODUCT_MISMATCH: 'El lote pertenece a otro producto.'
});

export const requiresDocumentedReceipt = (product) => {
  const pharmacy = getPharmacyClassification(product || {});
  return pharmacy.recorded && (pharmacy.kind === 'medicine' || strictTracked(product));
};

const codeOf = (batch) => manufacturerKey(batch?.manufacturerBatchId ?? batch?.manufacturer_batch_id);

// The repository checks before enqueueing. Dexie repeats the check against
// current rows inside the write transaction, including archived identities.
export async function batchEditError(product, original, next, loadBatches, getZone) {
  if (original?.productId && original.productId !== next.productId) return 'BATCH_PRODUCT_MISMATCH';
  const documented = requiresDocumentedReceipt(product);
  const increasing = Number(next.stock) > Number(original?.stock || 0);
  if (increasing && documented) return 'PHARMACY_BATCH_STOCK_INCREASE_REQUIRES_DOCUMENTED_RECEIPT';
  if (increasing && strictTracked(product)) {
    const zone = await getZone();
    if (!isCurrentReceiptDate(next, zone) || (original?.expiryDate && !isCurrentReceiptDate(original, zone))) {
      return 'PHARMACY_EXPIRED_BATCH';
    }
  }
  const oldCode = codeOf(original);
  const code = codeOf(next);
  if (!documented && !oldCode && !code) return null;
  if (isBatchArchived(original) && !next.deletedAt && !next.deleted_at
    && next.isActive !== false && next.status !== 'archived') return 'PHARMACY_ARCHIVED_BATCH_EXISTS';
  if (!code && !oldCode) return null;
  if (oldCode && oldCode === code && !documented) return null;
  const batches = await loadBatches();
  if (!documented && requiresVariant(product || {}, [...batches, next])) return null;
  if (oldCode && oldCode !== code) return 'PHARMACY_BATCH_IDENTITY_IMMUTABLE';
  const medicine = documented && getPharmacyClassification(product).kind === 'medicine';
  if (oldCode && !medicine) return null;
  const conflict = batches.find((batch) => batch.id !== next.id && codeOf(batch) === code);
  if (!conflict) return null;
  if (isBatchArchived(conflict)) return 'PHARMACY_ARCHIVED_BATCH_EXISTS';
  if (!medicine && extractCalendarDate(conflict.expiryDate) !== extractCalendarDate(next.expiryDate)) {
    return 'BATCH_EXPIRY_CONFLICT';
  }
  return 'PHARMACY_EXISTING_BATCH_REQUIRED';
}
