import { ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED } from '../ecommerce/ecommercePosErrorCodes';
import Logger from '../Logger';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import { hasCommittedCheckoutReceipt } from '../auth/committedCheckoutLockReconciliation';
import { getStableDeviceId } from '../supabase';
import { db, STORES } from '../db/dexie';
import { useAppStore } from '../../store/useAppStore';
import { syncOutboxService } from '../sync/syncOutboxService';
import {
  getLicenseKeyFromDetails,
  isCloudSalesBaseSyncEnabled,
  OUTBOX_STATUS,
  SYNC_ENTITY_TYPES,
  SYNC_OPERATIONS
} from '../sync/syncConstants';
import { localSaleToCloudShadowPayload } from './salesCloudMapper';
import { salesCloudRepository } from './salesCloudRepository';
import { hasConfirmedShadowSale } from './salesShadowEvents';
import { salesCloudLocalRepository } from './salesCloudLocalRepository';

const LEGACY_SHADOW_RECEIPT_STATUS = Object.freeze({
  completed: 'closed', complete: 'closed', paid: 'closed', canceled: 'cancelled'
});

const isOnline = () => typeof navigator === 'undefined' || navigator.onLine !== false;
const getDurableOriginActor = (payload) => payload?.sale?.origin_actor_key ? {
  actorKey: payload.sale.origin_actor_key,
  actorGeneration: payload.sale.origin_actor_generation
} : null;
const stableJson = (value) => {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
};
const isValidDurableShadowOperation = (operation, saleId, licenseKey) => Boolean(
  operation?.licenseKey === licenseKey
  && operation?.entityType === SYNC_ENTITY_TYPES.SALE
  && operation?.operation === SYNC_OPERATIONS.UPSERT_SHADOW
  && operation?.entityId === saleId
  && operation?.id === operation?.idempotencyKey
  && operation?.payload?.sale?.id === saleId
  && typeof operation?.payload?.sale?.metadata?.originDeviceRef === 'string'
  && operation.payload.sale.metadata.originDeviceRef.trim().length > 0
  && operation?.payload?.idempotencyKey === operation?.idempotencyKey
  && Array.isArray(operation?.payload?.items)
  && Array.isArray(operation?.payload?.payments)
);
export const isShadowIdempotencyConflict = (error) => /IDEMPOTENCY_CONFLICT|PAYLOAD_HASH_MISMATCH|SHADOW_(?:SALE_IDENTITY|DEPENDENCY|ACK_IDENTITY)_CONFLICT/i.test(
  `${error?.code || ''} ${error?.message || ''}`
);
const isEcommerceReviewRequired = (error) => /ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED/.test(
  `${error?.code || ''} ${error?.message || ''} ${error?.details || ''} ${error?.hint || ''}`
);

const getContext = async () => {
  const state = useAppStore.getState();
  const licenseDetails = state?.licenseDetails || null;
  const licenseKey = getLicenseKeyFromDetails(licenseDetails);
  const deviceId = await getStableDeviceId().catch(() => 'device');

  return {
    licenseDetails,
    licenseKey,
    deviceId,
    enabled: Boolean(licenseKey && isCloudSalesBaseSyncEnabled(licenseDetails))
  };
};

const enqueueShadow = async ({
  licenseKey,
  saleId,
  payload,
  reason,
  captureCurrentActor,
  originActor = null
}) => {
  if (!licenseKey || !saleId) return null;

  return syncOutboxService.enqueueOperation({
    licenseKey,
    entityType: SYNC_ENTITY_TYPES.SALE,
    operation: SYNC_OPERATIONS.UPSERT_SHADOW,
    entityId: saleId,
    payload,
    idempotencyKey: payload.idempotencyKey,
    actorSensitive: true,
    captureCurrentActor: captureCurrentActor === true,
    originActor,
    metadata: {
      phase: 'fase6a_sales_cloud_base',
      sourceMode: 'shadow',
      effectsStatus: 'local_applied',
      reason
    }
  });
};

// Both the immediate path and the outbox drain must use the same frozen request
// and complete the current claim before acknowledging a server result.
export const dispatchShadowClaim = async (operation, actorHandle) => {
  const compensation = operation.operation === SYNC_OPERATIONS.CANCEL_SHADOW;
  const versionedSale = operation.metadata?.contractVersion === 2 && !compensation;
  const permission = compensation ? 'refunds' : 'pos';
  actorHandle.assertCurrent(permission);
  const payload = operation.payload;
  const deviceRef = compensation ? payload?.device_ref : payload?.sale?.metadata?.originDeviceRef;
  if (operation.actorOwnershipStatus !== 'bound'
    || operation.originActorKey !== actorHandle.actorKey
    || (compensation ? payload?.actor_key : payload?.sale?.origin_actor_key) !== actorHandle.actorKey
    || !deviceRef || deviceRef !== actorHandle.deviceRef) {
    throw Object.assign(new Error('SHADOW_ORIGIN_REQUIRES_ORIGINAL_ACTOR_AND_DEVICE'), { retryable: false });
  }

  const localSale = await salesCloudLocalRepository.getSaleById(operation.entityId);
  actorHandle.assertCurrent(permission);
  if (compensation
    ? localSale?.status !== 'cancelled' || localSale.cloudShadowCancellationEventKey !== operation.id
      || payload.sale_id !== operation.entityId || payload.event_key !== operation.id
      || payload.receipt?.id !== localSale.cancellationFinancials?.cancellationId
      || payload.original_key !== localSale.cloudShadowIdempotencyKey
    : !isValidDurableShadowOperation(operation, operation.entityId, operation.licenseKey)
      || !localSale || localSale.sourceMode === 'cloud_committed' || localSale.status !== payload.sale.status
      || (versionedSale && (!localSale.localReceiptId || localSale.localReceiptId !== payload.sale.metadata.localReceiptId))) {
    throw Object.assign(new Error('SHADOW_REQUIRES_RECONCILIATION'), { code: 'SHADOW_REQUIRES_RECONCILIATION', retryable: false });
  }

  const args = { licenseKey: operation.licenseKey, actorHandle };
  const response = await (compensation || versionedSale
    ? salesCloudRepository.replicateLocalSale({
      ...args,
      event: compensation ? payload : {
        version: 2, kind: 'sale', sale_id: operation.entityId, event_key: operation.id,
        sale: payload.sale, items: payload.items, payments: payload.payments
      }
    })
    : salesCloudRepository.upsertSaleShadow({ ...args, ...payload }));
  actorHandle.assertCurrent(permission);

  if (response?.success !== true) {
    throw Object.assign(new Error(response?.code || 'SHADOW_ACK_UNAVAILABLE'), {
      code: response?.code, retryable: response?.retryable
    });
  }
  // The v1 writer normalizes historical completion labels in its receipt.
  const originalStatus = String(payload.sale?.status || '').trim().toLowerCase();
  const expectedStatus = compensation ? 'cancelled'
    : (LEGACY_SHADOW_RECEIPT_STATUS[originalStatus] || originalStatus);
  if (response.sale?.id !== operation.entityId || response.sale.source_mode !== 'shadow'
    || response.sale.status !== expectedStatus
    || (compensation ? response.event_key !== operation.id
      : response.idempotency_key !== operation.id && response.sale.idempotency_key !== operation.id)) {
    throw Object.assign(new Error('SHADOW_ACK_IDENTITY_CONFLICT'), { retryable: false });
  }

  const accepted = await salesCloudLocalRepository.completeShadowClaim(operation, response, { actorHandle, permission });
  return accepted ? response : null;
};

export const salesCloudShadowService = {
  async inspectCancellationDependency(sale, { licenseKey, actorHandle }) {
    if (!licenseKey || !sale?.cloudShadowIdempotencyKey || sale.status !== 'closed' || !isOnline()) return null;
    actorHandle.assertCurrent('refunds');
    const operations = await syncOutboxService.listOperationsForEntity({
      licenseKey, entityType: SYNC_ENTITY_TYPES.SALE, entityId: sale.id
    });
    const operation = operations.find(row => row.id === sale.cloudShadowIdempotencyKey);
    actorHandle.assertCurrent('refunds');
    if (!hasConfirmedShadowSale(operation, sale, licenseKey)) return null;
    const { payload } = operation;
    try {
      const result = await salesCloudRepository.replicateLocalSale({
        licenseKey,
        actorHandle,
        event: {
          version: 2, kind: 'inspect', sale_id: sale.id, original_key: operation.id,
          sale: payload.sale, items: payload.items, payments: payload.payments
        }
      });
      return result?.success === true ? result : null;
    } catch (error) {
      actorHandle.assertCurrent('refunds');
      Logger.warn('[SalesCloud/Shadow] No se pudo confirmar la dependencia de cancelación:', error?.code || error?.message);
      return null;
    }
  },

  async persistShadowMessageForCommittedLocalSale(localSale) {
    if (!localSale?.id) return { success: false, blocked: true, reason: 'sale_id_missing' };

    const context = await getContext();
    if (!context.enabled) return { skipped: true, reason: 'cloud_sales_sync_base_disabled' };
    if (localSale.cloudShadowMessageContractVersion === 2) {
      const operation = await syncOutboxService.getOperation(localSale.cloudShadowIdempotencyKey, { licenseKey: context.licenseKey });
      return isValidDurableShadowOperation(operation, localSale.id, context.licenseKey)
        ? { success: true, operation, persisted: true }
        : { success: false, blocked: true, reason: 'immutable_shadow_message_missing' };
    }
    if (localSale.cloudShadowMessageContractVersion !== 1
        || !localSale.cloudShadowIdempotencyKey
        || !localSale.cloudShadowOriginDeviceRef) {
      return { success: false, blocked: true, reason: 'shadow_message_recovery_marker_missing' };
    }

    let actorHandle;
    try {
      actorHandle = actorRuntimeController.capture('pos');
      actorHandle.assertCurrent('pos');
    } catch (error) {
      return { success: false, blocked: true, reason: error?.code || 'shadow_origin_actor_unavailable' };
    }

    const persistedSale = await salesCloudLocalRepository.getSaleById(localSale.id);
    if (!persistedSale
        || persistedSale.cloudShadowMessageContractVersion !== 1
        || persistedSale.cloudShadowIdempotencyKey !== localSale.cloudShadowIdempotencyKey
        || persistedSale.status !== 'closed') {
      return { success: false, blocked: true, reason: 'shadow_committed_sale_changed' };
    }

    const originActorKey = persistedSale.cashOriginActorKey || persistedSale.originActorKey || null;
    const originDeviceRef = persistedSale.cloudShadowOriginDeviceRef;
    if (!originActorKey
        || originActorKey !== actorHandle.actorKey
        || originDeviceRef !== actorHandle.deviceRef
        || persistedSale.localCommitBinding?.actorKey !== originActorKey
        || persistedSale.localCommitBinding?.deviceRef !== originDeviceRef
        || persistedSale.checkoutActorKey !== originActorKey
        || !persistedSale.checkoutAttemptId
        || persistedSale.checkoutAttemptId !== persistedSale.localCheckoutAttemptId) {
      return { success: false, blocked: true, reason: 'SHADOW_ORIGIN_REQUIRES_ORIGINAL_ACTOR_AND_DEVICE' };
    }

    const logs = await db.table(STORES.TRANSACTION_LOG)
      .filter((row) => row?.saleId === persistedSale.id)
      .toArray();
    if (!hasCommittedCheckoutReceipt({ ...persistedSale, isLockedForCheckout: true }, logs)) {
      return { success: false, blocked: true, reason: 'SHADOW_LOCAL_COMMIT_RECEIPT_MISSING' };
    }

    const candidatePayload = localSaleToCloudShadowPayload(persistedSale, {
      deviceId: context.deviceId,
      reason: 'local_commit_recovery'
    });
    if (candidatePayload.idempotencyKey !== persistedSale.cloudShadowIdempotencyKey
        || candidatePayload.sale?.metadata?.originDeviceRef !== originDeviceRef
        || candidatePayload.sale?.origin_actor_key !== originActorKey) {
      return { success: false, blocked: true, reason: 'SHADOW_COMMITTED_MESSAGE_IDENTITY_MISMATCH' };
    }

    const operation = await enqueueShadow({
      licenseKey: context.licenseKey,
      saleId: persistedSale.id,
      payload: candidatePayload,
      reason: 'local_commit_recovery',
      captureCurrentActor: false,
      originActor: {
        actorKey: originActorKey,
        actorGeneration: persistedSale.cashOriginActorGeneration ?? persistedSale.originActorGeneration ?? null
      }
    });
    actorHandle.assertCurrent('pos');

    if (!isValidDurableShadowOperation(operation, persistedSale.id, context.licenseKey)
        || stableJson(operation.payload) !== stableJson(candidatePayload)
        || operation.actorOwnershipStatus !== 'bound'
        || operation.originActorKey !== originActorKey) {
      if (operation?.id && operation.status !== OUTBOX_STATUS.SYNCED) {
        await syncOutboxService.markConflict(operation.id, {
          code: 'SHADOW_IDEMPOTENCY_PAYLOAD_CONFLICT',
          idempotencyKey: operation.idempotencyKey
        }, { licenseKey: context.licenseKey });
      }
      return { success: false, blocked: true, reason: 'SHADOW_IDEMPOTENCY_PAYLOAD_CONFLICT' };
    }

    return { success: true, operation, persisted: true };
  },

  async syncSaleShadowAfterLocalCommit(localSale, options = {}) {
    if (!localSale?.id) return { skipped: true, reason: 'sale_id_missing' };

    const context = await getContext();
    if (!context.enabled) return { skipped: true, reason: 'cloud_sales_sync_base_disabled' };
    let actorHandle;
    try {
      actorHandle = actorRuntimeController.capture('pos');
      actorHandle.assertCurrent('pos');
    } catch (error) {
      return { success: false, pending: true, blocked: true, reason: error?.code || 'shadow_origin_actor_unavailable' };
    }

    let operation = options.outboxOperation || null;
    if (!operation && localSale.cloudShadowMessageContractVersion === 2) {
      operation = await syncOutboxService.getOperation(localSale.cloudShadowIdempotencyKey, { licenseKey: context.licenseKey });
      if (!operation) return { success: false, blocked: true, reason: 'immutable_shadow_message_missing' };
    }

    await salesCloudLocalRepository.markShadowPending(localSale.id, {
      reason: isOnline() ? 'sync_attempt_started' : 'offline_shadow_pending'
    });

    if (!operation && options?.retry === true) {
      return {
        success: false,
        pending: true,
        blocked: true,
        reason: 'immutable_shadow_message_missing'
      };
    }

    let candidatePayload = null;
    if (!operation) {
      candidatePayload = localSaleToCloudShadowPayload(localSale, {
        ...options,
        deviceId: context.deviceId
      });
      try {
        // Persist the exact Shadow request before its first network dispatch.
        // A lost response or a closed tab can then only retry this same payload.
        operation = await enqueueShadow({
          licenseKey: context.licenseKey,
          saleId: localSale.id,
          payload: candidatePayload,
          reason: isOnline() ? 'initial_dispatch' : 'offline',
          captureCurrentActor: false,
          // Never attach the currently signed-in actor to a legacy sale that
          // lacks durable origin identity. Such rows remain held for review.
          originActor: getDurableOriginActor(candidatePayload)
        });
        actorHandle.assertCurrent('pos');
      } catch (error) {
        Logger.warn('[SalesCloud/Shadow] No se pudo guardar el mensaje inmutable:', error);
        await salesCloudLocalRepository.markShadowFailed(localSale.id, error);
        return { success: false, pending: true, error, reason: 'immutable_message_persistence_failed' };
      }

      if (stableJson(operation?.payload) !== stableJson(candidatePayload)) {
        const conflict = {
          code: 'SHADOW_IDEMPOTENCY_PAYLOAD_CONFLICT',
          idempotencyKey: operation?.idempotencyKey || candidatePayload.idempotencyKey
        };
        if (operation?.id && operation?.status !== OUTBOX_STATUS.SYNCED) {
          await syncOutboxService.markConflict(operation.id, conflict, { licenseKey: context.licenseKey });
        }
        await salesCloudLocalRepository.markShadowFailed(localSale.id, new Error(conflict.code));
        return { success: false, pending: true, blocked: true, reason: conflict.code };
      }
    }

    if (!isValidDurableShadowOperation(operation, localSale.id, context.licenseKey)) {
      const error = new Error('SHADOW_IMMUTABLE_MESSAGE_INVALID');
      await salesCloudLocalRepository.markShadowFailed(localSale.id, error);
      return { success: false, pending: true, blocked: true, error, reason: error.message };
    }

    if (operation.actorOwnershipStatus !== 'bound'
        || !operation.originActorKey
        || operation.originActorKey !== actorHandle.actorKey
        || operation.payload?.sale?.origin_actor_key !== operation.originActorKey) {
      return { success: false, pending: true, blocked: true, reason: 'SHADOW_ORIGIN_ACTOR_REQUIRES_RECONCILIATION' };
    }
    const originDeviceRef = operation.payload?.sale?.metadata?.originDeviceRef;
    if (!originDeviceRef || originDeviceRef !== actorHandle.deviceRef) {
      return { success: false, pending: true, blocked: true, reason: 'SHADOW_ORIGIN_DEVICE_REQUIRES_RECONCILIATION' };
    }

    const payload = operation.payload;
    const applyCompletedShadow = completedOperation => ({
      success: true, response: completedOperation.result, recoveredFromOutbox: true
    });

    if (String(localSale.status || '') !== String(payload.sale.status || '')) {
      if (operation.status === OUTBOX_STATUS.SYNCED && operation.result) {
        const error = new Error('SHADOW_REQUIRES_RECONCILIATION');
        await salesCloudLocalRepository.markShadowFailed(localSale.id, error);
        return { success: false, pending: true, blocked: true, reason: error.message };
      }
      const conflict = { code: 'SHADOW_REQUIRES_RECONCILIATION', reason: 'local_sale_status_changed' };
      await syncOutboxService.markConflict(operation.id, conflict, { licenseKey: context.licenseKey });
      await salesCloudLocalRepository.markShadowFailed(localSale.id, new Error(conflict.code));
      return { success: false, pending: true, blocked: true, reason: conflict.code };
    }

    if (operation.status === OUTBOX_STATUS.SYNCED && operation.result) {
      return applyCompletedShadow(operation);
    }

    if ([OUTBOX_STATUS.CONFLICT, OUTBOX_STATUS.UPDATE_REQUIRED].includes(operation.status)) {
      return { success: false, pending: true, blocked: true, reason: operation.lastError || operation.status };
    }

    if (operation.status === OUTBOX_STATUS.PROCESSING) {
      return { success: false, pending: true, reason: 'shadow_dispatch_in_progress' };
    }

    if (operation.status !== OUTBOX_STATUS.PENDING) {
      return { success: false, pending: true, blocked: true, reason: operation.lastError || operation.status || 'shadow_outbox_state_unknown' };
    }

    if (operation.nextRetryAt && Date.parse(operation.nextRetryAt) > Date.now()) {
      return { success: false, pending: true, reason: 'shadow_retry_not_due' };
    }

    if (!isOnline()) {
      return { success: false, pending: true, reason: 'offline' };
    }

    const claimed = await syncOutboxService.claimPendingOperation(operation, {
      licenseKey: context.licenseKey,
      isCurrent: () => {
        try {
          actorHandle.assertCurrent('pos');
          return isOnline();
        } catch {
          return false;
        }
      }
    });
    if (!claimed) {
      const current = await syncOutboxService.getOperation(operation.id, { licenseKey: context.licenseKey });
      if (current?.status === OUTBOX_STATUS.SYNCED && current.result) {
        return applyCompletedShadow(current);
      }
      if ([OUTBOX_STATUS.CONFLICT, OUTBOX_STATUS.UPDATE_REQUIRED].includes(current?.status)) {
        return { success: false, pending: true, blocked: true, reason: current.lastError || current.status };
      }
      return { success: false, pending: true, reason: current?.status === OUTBOX_STATUS.PROCESSING
        ? 'shadow_dispatch_in_progress'
        : 'shadow_outbox_claim_unavailable' };
    }
    operation = claimed;

    try {
      const response = await dispatchShadowClaim(operation, actorHandle);
      return response ? { success: true, response } : { success: false, pending: true, reason: 'shadow_claim_changed' };
    } catch (error) {
      Logger.warn('[SalesCloud/Shadow] Sync shadow fallo sin revertir venta local:', error);
      try { actorHandle.assertCurrent('pos'); }
      catch { return { success: false, pending: true, error }; }
      if (isShadowIdempotencyConflict(error)) {
        await syncOutboxService.markConflict(operation.id, {
          code: 'SHADOW_REMOTE_IDEMPOTENCY_CONFLICT',
          serverCode: error?.code || null
        }, { licenseKey: context.licenseKey, claimToken: operation.claimToken });
        return { success: false, pending: true, blocked: true, reason: 'SHADOW_REMOTE_IDEMPOTENCY_CONFLICT' };
      }
      if (isEcommerceReviewRequired(error)) {
        await syncOutboxService.markConflict(operation.id, {
          code: 'SHADOW_ECOMMERCE_REVIEW_REQUIRED',
          serverCode: error?.code || null,
          serverMessage: ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED
        }, { licenseKey: context.licenseKey, claimToken: operation.claimToken });
        return { success: false, pending: true, blocked: true, reason: 'SHADOW_ECOMMERCE_REVIEW_REQUIRED' };
      }
      await syncOutboxService.markFailed(operation.id, error, {
        retry: error?.retryable !== false && error?.code !== '23505'
          && !/SHADOW_(?:AUTHORITY|SALE_PAYLOAD|EVENT|CANCELLATION|REFUND)_INVALID/.test(error?.message || ''),
        onlyProcessing: true,
        claimToken: operation.claimToken,
        licenseKey: context.licenseKey
      }).catch((queueError) => Logger.warn('[SalesCloud/Shadow] No se pudo actualizar el reintento:', queueError));

      return { success: false, pending: true, error };
    }
  },

  async retryPendingShadowSales({ limit = 10 } = {}) {
    const context = await getContext();
    if (!context.enabled || !isOnline()) return { skipped: true };

    const pendingSales = await salesCloudLocalRepository.getPendingShadowSales({ limit });
    let synced = 0;
    let failed = 0;
    let blocked = 0;

    for (const sale of pendingSales) {
      const operations = await syncOutboxService.listOperationsForEntity({
        licenseKey: context.licenseKey,
        entityType: SYNC_ENTITY_TYPES.SALE,
        entityId: sale.id
      });
      let messages = operations.filter((operation) => (
        operation?.operation === SYNC_OPERATIONS.UPSERT_SHADOW
        && isValidDurableShadowOperation(operation, sale.id, context.licenseKey)
      ));
      if (messages.length === 0 && sale.cloudShadowMessageContractVersion === 1) {
        const recovery = await this.persistShadowMessageForCommittedLocalSale(sale);
        if (!recovery?.success || !recovery.operation) {
          blocked += 1;
          Logger.warn('[SalesCloud/Shadow] Commit local actual sin mensaje recuperable; requiere revisión.', {
            saleId: sale.id,
            reason: recovery?.reason || 'shadow_message_recovery_failed'
          });
          continue;
        }
        messages = [recovery.operation];
      }
      if (messages.length !== 1) {
        blocked += 1;
        Logger.warn('[SalesCloud/Shadow] Venta pendiente sin mensaje inmutable único; requiere conciliación.', {
          saleId: sale.id,
          messageCount: messages.length
        });
        continue;
      }

      const operation = messages[0];
      if (operation.status === OUTBOX_STATUS.PROCESSING) {
        continue;
      }
      if ([OUTBOX_STATUS.CONFLICT, OUTBOX_STATUS.UPDATE_REQUIRED].includes(operation.status)) {
        blocked += 1;
        continue;
      }
      if (operation.status !== OUTBOX_STATUS.PENDING && operation.status !== OUTBOX_STATUS.SYNCED) {
        blocked += 1;
        continue;
      }
      if (operation.status === OUTBOX_STATUS.PENDING
          && operation.nextRetryAt && Date.parse(operation.nextRetryAt) > Date.now()) {
        continue;
      }

      // Retries reuse the persisted request verbatim. A legacy pending sale
      // without one is held for reconciliation instead of being rebuilt.
      const result = await this.syncSaleShadowAfterLocalCommit(sale, {
        retry: true,
        outboxOperation: operation
      });
      if (result?.success) synced += 1;
      else if (result?.blocked) blocked += 1;
      else if (!result?.skipped) failed += 1;
    }

    return { success: true, synced, failed, blocked };
  }
};

export default salesCloudShadowService;
