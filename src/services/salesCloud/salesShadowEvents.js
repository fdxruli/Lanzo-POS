import { buildSyncOutboxRecord } from '../sync/syncOutboxService';
import { OUTBOX_STATUS, SYNC_ENTITY_TYPES, SYNC_OPERATIONS } from '../sync/syncConstants';
import { localSaleToCloudShadowPayload } from './salesCloudMapper';

export const buildShadowSaleRecord = (sale, licenseKey, receiptId) => {
  const payload = localSaleToCloudShadowPayload(sale);
  if (!licenseKey || !receiptId || !payload.sale.origin_actor_key
    || !payload.sale.metadata.originDeviceRef || payload.sale.status !== 'closed') {
    throw new Error('SHADOW_LOCAL_RECEIPT_BINDING_INVALID');
  }
  Object.assign(payload.sale, { source_mode: 'shadow', effects_status: 'local_applied' });
  payload.sale.metadata.localReceiptId = receiptId;
  payload.sale.metadata.replicationContractVersion = 2;
  // Shadow tables use globally unique projection IDs. Preserve the original
  // Local line and tender IDs separately for the receipt and compensation.
  payload.items = payload.items.map((item, index) => ({
    ...item, id: `${sale.id}:item:${index + 1}`,
    metadata: { ...item.metadata, sourceLineId: item.id }
  }));
  payload.payments = payload.payments.map((payment, index) => ({
    ...payment, id: `${sale.id}:payment:${index + 1}`,
    metadata: { ...payment.metadata, sourcePaymentId: payment.id }
  }));
  return buildSyncOutboxRecord({
    licenseKey,
    entityType: SYNC_ENTITY_TYPES.SALE,
    operation: SYNC_OPERATIONS.UPSERT_SHADOW,
    entityId: sale.id,
    idempotencyKey: payload.idempotencyKey,
    payload,
    actorSensitive: true,
    originActor: { actorKey: payload.sale.origin_actor_key, actorGeneration: payload.sale.origin_actor_generation },
    metadata: { phase: 'fase6a_sales_cloud_base', sourceMode: 'shadow', reason: 'local_commit', contractVersion: 2 }
  });
};

export const hasConfirmedShadowSale = (operation, sale, licenseKey) => Boolean(
  licenseKey && sale?.id && operation?.licenseKey === licenseKey && operation.entityId === sale.id
  && operation.operation === SYNC_OPERATIONS.UPSERT_SHADOW && operation.entityType === SYNC_ENTITY_TYPES.SALE
  && operation.status === OUTBOX_STATUS.SYNCED && operation.id === sale.cloudShadowIdempotencyKey
  && operation.idempotencyKey === operation.id && operation.payload?.idempotencyKey === operation.id
  && operation.result?.success === true && operation.result.sale?.id === sale.id
  && operation.result.sale.source_mode === 'shadow' && operation.result.sale.status === 'closed'
  && operation.actorOwnershipStatus === 'bound' && operation.originActorKey
  && operation.originActorKey === operation.payload.sale?.origin_actor_key
  && operation.originActorKey === (sale.cashOriginActorKey || sale.originActorKey)
  && sale.cloudShadowOriginDeviceRef
  && operation.payload.sale?.metadata?.originDeviceRef === sale.cloudShadowOriginDeviceRef
);

export const buildShadowCancellationRecord = (sale, { dependency, licenseKey, actor, collectionEvidence = [] }) => {
  const version = collectionEvidence.length > 0 ? 3 : 2;
  const eventKey = `sales.shadow_cancel:${sale.id}`;
  return buildSyncOutboxRecord({
    licenseKey,
    entityType: SYNC_ENTITY_TYPES.SALE_CANCELLATION,
    operation: SYNC_OPERATIONS.CANCEL_SHADOW,
    entityId: sale.id,
    idempotencyKey: eventKey,
    actorSensitive: true,
    originActor: actor,
    createdAt: sale.cancelledAt,
    metadata: { sourceMode: 'shadow', contractVersion: version, dependsOn: dependency.original_key },
    payload: {
      version,
      kind: 'cancel',
      sale_id: sale.id,
      event_key: eventKey,
      original_key: dependency.original_key,
      original_hash: dependency.original_hash,
      actor_key: actor.actorKey,
      device_ref: actor.deviceRef,
      receipt: {
        ...(version === 3 ? { collections: collectionEvidence } : {}),
        id: sale.cancellationId,
        cancelled_at: sale.cancelledAt,
        reason: sale.cancelReason,
        refunds: sale.cancellationFinancials.refunds.map(({ method, amount, cashMovementId }) => ({ method, amount, cashMovementId })),
        disposition: sale.cancellationDisposition.map(({ lineId, action, quantity }) => ({ lineId, action, quantity })),
        inventory_reversal_ids: sale.inventoryReversalEventIds,
        waste_ids: sale.cancellationWasteRecordIds,
        credit_ledger_id: sale.creditStatus === 'CANCELLED' ? `cancel-credit:${sale.cancellationId}` : null
      }
    }
  });
};
