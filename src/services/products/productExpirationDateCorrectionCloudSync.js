import { db, STORES } from '../db/dexie';
import { extractCalendarDate } from '../../utils/dateUtils';
import { normalizeExpirationDateCorrectionPatch } from '../expirationDateCorrection';
import { hasBatchChangedSinceSnapshot } from './batchEditSnapshot';
import { isBatchArchived } from './batchStatus';
import { PRODUCT_SYNC_STATUS } from './productConstants';
import { notifyProductsChanged } from './productEvents';
import { productCloudRepository } from './productCloudRepository';

const nowIso = () => new Date().toISOString();

const hasConfirmedDates = (batch, datePatch) => Object.entries(datePatch || {}).every(([field, value]) => {
  const serverField = field === 'expiryDate' ? 'expiry_date' : 'alert_target_date';
  return extractCalendarDate(batch?.[field] ?? batch?.[serverField]) === extractCalendarDate(value);
});

export const isExpirationDateCorrectionConfirmed = ({
  response, batchSnapshot, datePatch, expectedVersion, idempotencyKey
}) => {
  const batch = response?.batch;
  const serverVersion = Number(response?.server_version ?? batch?.server_version ?? batch?.serverVersion);
  return response?.success === true
    && response?.idempotency_key === idempotencyKey
    && String(batch?.id ?? '') === String(batchSnapshot?.id ?? '')
    && String(batch?.product_id ?? batch?.productId ?? '') === String(batchSnapshot?.productId ?? '')
    && Number.isInteger(serverVersion) && serverVersion > expectedVersion
    && hasConfirmedDates(batch, datePatch);
};

export const isExpirationDateCorrectionReplayConfirmed = (response, operation) => {
  const correction = operation?.payload?.expirationDateCorrection;
  const snapshot = operation?.payload?.batchSnapshot;
  const expectedVersion = Number(operation?.payload?.expectedVersion ?? operation?.expectedVersion);
  const serverVersion = Number(response?.server_version ?? response?.batch?.server_version ?? response?.batch?.serverVersion);
  return Boolean(correction && snapshot && correction.datePatch)
    && response?.success === true
    && response?.idempotency_key === (operation.idempotencyKey || operation.id)
    && String(correction.batchId) === String(operation.entityId)
    && String(correction.productId) === String(snapshot.productId)
    && String(response?.batch?.id ?? '') === String(operation.entityId)
    && String(response?.batch?.product_id ?? response?.batch?.productId ?? '') === String(snapshot.productId)
    && Number.isInteger(expectedVersion) && expectedVersion > 0
    && Number.isInteger(serverVersion) && serverVersion > expectedVersion
    && hasConfirmedDates(response.batch, correction.datePatch);
};

export const isExpirationDateCorrectionReplayReady = ({ operation, currentRecord, expectedVersion }) => {
  const correction = operation?.payload?.expirationDateCorrection;
  const snapshot = operation?.payload?.batchSnapshot;
  const localVersion = Number(currentRecord?.serverVersion ?? currentRecord?.server_version);
  return Boolean(correction && snapshot && currentRecord)
    && String(snapshot.id) === String(operation.entityId)
    && String(snapshot.productId) === String(correction.productId)
    && String(correction.batchId) === String(operation.entityId)
    && String(currentRecord.productId ?? currentRecord.product_id) === String(snapshot.productId)
    && localVersion === expectedVersion
    && currentRecord.syncStatus === PRODUCT_SYNC_STATUS.PENDING
    && currentRecord.pendingOperationId === (operation.idempotencyKey || operation.id)
    && currentRecord.localMutationId === (operation.idempotencyKey || operation.id)
    && !hasBatchChangedSinceSnapshot(snapshot, currentRecord, { ignoreExpirationDates: true });
};

export const applyExpirationDateCorrectionCloud = async ({
  batchSnapshot, datePatch, responseBatch, idempotencyKey = null, pending = false, actorHandle = null,
  beforeWrite = null
} = {}) => {
  const normalizedPatch = normalizeExpirationDateCorrectionPatch(datePatch);
  if (!batchSnapshot?.id || !batchSnapshot?.productId || !responseBatch?.id
    || String(responseBatch.id) !== String(batchSnapshot.id)
    || String(responseBatch.product_id || responseBatch.productId) !== String(batchSnapshot.productId)) {
    return { applied: false, code: 'BATCH_SYNC_CONFIRMATION_INVALID' };
  }
  const expectedVersion = Number(batchSnapshot.serverVersion ?? batchSnapshot.server_version);
  const responseVersion = Number(responseBatch.server_version ?? responseBatch.serverVersion);
  if (!Number.isInteger(expectedVersion) || expectedVersion <= 0
    || !Number.isInteger(responseVersion) || responseVersion <= expectedVersion) {
    return { applied: false, code: 'BATCH_SYNC_CONFIRMATION_INVALID' };
  }

  if (!db.isOpen()) await db.open();
  const batches = db.table(STORES.PRODUCT_BATCHES);
  const products = db.table(STORES.MENU);
  return db.transaction('rw', [batches, products], async () => {
    if (typeof beforeWrite === 'function') await beforeWrite();
    actorHandle?.assertCurrent?.();
    const current = await batches.get(batchSnapshot.id);
    const product = await products.get(batchSnapshot.productId);
    if (!current || !product || String(current.productId) !== String(batchSnapshot.productId)
      || String(product.id) !== String(batchSnapshot.productId)
      || isBatchArchived(current) || current.isActive === false || current.deletionPending
      || product.isActive === false || product.deletedAt || product.deleted_at || product.deleted_timestamp) {
      return { applied: false, code: 'BATCH_NOT_AVAILABLE' };
    }

    const currentVersion = Number(current.serverVersion ?? current.server_version);
    const currentMatchesCorrection = hasConfirmedDates(current, normalizedPatch);
    if (currentVersion > responseVersion) {
      if (!pending || !currentMatchesCorrection || current.pendingOperationId !== idempotencyKey) {
        return { applied: false, code: 'BATCH_CHANGED_AFTER_SAVE' };
      }
      if (typeof beforeWrite === 'function') await beforeWrite();
      const cleared = await batches.update(current.id, {
        syncStatus: PRODUCT_SYNC_STATUS.SYNCED,
        lastSyncedAt: responseBatch.updated_at || nowIso(),
        pendingOperationId: null,
        localMutationId: null,
        conflictReason: null
      });
      if (typeof beforeWrite === 'function') await beforeWrite();
      actorHandle?.assertCurrent?.();
      return { applied: Boolean(cleared), batch: await batches.get(current.id), alreadyNewer: true };
    }

    if (pending) {
      if (current.pendingOperationId !== idempotencyKey || current.localMutationId !== idempotencyKey
        || hasBatchChangedSinceSnapshot(batchSnapshot, current, { ignoreExpirationDates: true })) {
        return { applied: false, code: 'BATCH_CHANGED_AFTER_SAVE' };
      }
    } else if (currentVersion !== expectedVersion || hasBatchChangedSinceSnapshot(batchSnapshot, current)) {
      return { applied: false, code: 'BATCH_CHANGED_AFTER_SAVE' };
    }

    const updatedAt = responseBatch.updated_at || nowIso();
    if (typeof beforeWrite === 'function') await beforeWrite();
    const updated = await batches.update(current.id, {
      ...normalizedPatch,
      serverVersion: responseVersion,
      updatedAt,
      syncStatus: PRODUCT_SYNC_STATUS.SYNCED,
      lastSyncedAt: updatedAt,
      pendingOperationId: null,
      localMutationId: null,
      conflictReason: null
    });
    if (typeof beforeWrite === 'function') await beforeWrite();
    actorHandle?.assertCurrent?.();
    return { applied: Boolean(updated), batch: await batches.get(current.id) };
  });
};

export const reconcileExpirationDateCorrectionReplay = async ({
  operation, response, idempotencyKey, actorHandle, getCurrentCatalogRecord, beforeWrite = null
}) => {
  if (!isExpirationDateCorrectionReplayConfirmed(response, operation)) {
    return { applied: false, code: 'BATCH_EXPIRATION_DATE_CONFIRMATION_MISSING' };
  }
  if (typeof beforeWrite === 'function') await beforeWrite();
  actorHandle?.assertCurrent?.();
  const correction = operation.payload.expirationDateCorrection;
  const batchSnapshot = operation.payload.batchSnapshot;
  const latestLocal = await getCurrentCatalogRecord(operation);
  if (!latestLocal || hasBatchChangedSinceSnapshot(
    batchSnapshot, latestLocal, { ignoreExpirationDates: true }
  )) return { applied: false, code: 'BATCH_CHANGED_AFTER_SAVE' };

  const applied = await applyExpirationDateCorrectionCloud({
    batchSnapshot,
    datePatch: correction.datePatch,
    responseBatch: response.batch,
    idempotencyKey,
    pending: true,
    actorHandle,
    beforeWrite
  });
  if (applied?.applied) notifyProductsChanged({
    source: 'productSyncHandler.expirationDateCorrection',
    operation: 'synced',
    productId: correction.productId,
    productIds: [correction.productId],
    timestamp: Date.now()
  });
  return applied;
};

export const saveExpirationDateCorrectionCloud = async ({
  actorHandle, licenseKey, batchSnapshot, datePatch, expectedVersion, idempotencyKey,
  pendingPayload, operation, enqueuePending, isRetryableCloudError,
  saveConflictIfNeeded, normalizeCloudFailure, assertCurrent, notify
}) => {
  let response;
  try {
    assertCurrent();
    response = await productCloudRepository.updateProductBatchExpiration({
      actorHandle, licenseKey, batchId: batchSnapshot.id, productId: batchSnapshot.productId,
      datePatch, expectedVersion, idempotencyKey
    });
    assertCurrent();
  } catch (error) {
    if (isRetryableCloudError(error)) {
      try {
        return await enqueuePending('Confirmación no disponible. Guardado localmente, pendiente de sincronizar.');
      } catch (pendingError) {
        return { success: false, code: pendingError?.code || 'BATCH_SYNC_CONFIRMATION_MISSING', message: pendingError?.message || 'No se pudo confirmar ni registrar la corrección para sincronización.' };
      }
    }
    return { success: false, code: error?.code || 'BATCH_SYNC_FAILED', message: error?.message || 'No se pudo guardar la corrección en Nube.', error };
  }

  if (response?.success === false) {
    if (response.code === 'IDEMPOTENCY_PROCESSING') {
      try {
        return await enqueuePending('La operación sigue en proceso. Guardado localmente, pendiente de confirmar en Nube.');
      } catch (error) {
        return { success: false, code: error?.code || response.code, message: error?.message || response.message };
      }
    }
    await saveConflictIfNeeded({ operation, response, localPayload: pendingPayload });
    return normalizeCloudFailure(response, 'BATCH_EXPIRATION_DATE_UPDATE_FAILED');
  }

  if (!isExpirationDateCorrectionConfirmed({
    response, batchSnapshot, datePatch, expectedVersion, idempotencyKey
  })) {
    try {
      return await enqueuePending('Confirmación no disponible. Guardado localmente, pendiente de confirmar en Nube.');
    } catch (error) {
      return { success: false, code: error?.code || 'BATCH_SYNC_CONFIRMATION_MISSING', message: error?.message || 'Nube no devolvió una confirmación completa. Conservamos la fecha capturada.' };
    }
  }

  const reconciliation = await applyExpirationDateCorrectionCloud({
    batchSnapshot, datePatch, responseBatch: response.batch, actorHandle, beforeWrite: assertCurrent
  });
  assertCurrent();
  if (!reconciliation?.applied) {
    return { success: false, code: reconciliation?.code || 'BATCH_LOCAL_RECONCILIATION_PENDING', message: 'Nube confirmó la fecha, pero el lote local cambió durante el guardado. Actualiza el catálogo para reconciliarlo.' };
  }
  notify?.();
  return { success: true, response };
};
