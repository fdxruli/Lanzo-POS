import { bindActorTransaction } from '../auth/bindActorTransaction';
import { db, STORES } from '../db/dexie';
import { registerFinancialProjectionHandler } from './financialProjectionRegistry';
import { publishCancellationCashUpdate } from './cancellationCashRefreshRoute';

const ensureOpen = async () => {
  if (!db.isOpen()) await db.open();
};

// Keep the recovery projector cold-import safe: this is the immutable response
// mapping used by cancellation projection, copied here to avoid pulling a
// route-only cancellation chunk into the administrative startup graph.
const mapCancellationResponseToLocalPatch = (response = {}) => {
  const sale = response.sale || {};
  const cancellation = response.cancellation || {};
  const cancelledAt = sale.cancelled_at || sale.cancelledAt || cancellation.created_at || new Date().toISOString();
  const cancellationId = sale.cancellation_id || sale.cancellationId || cancellation.id || null;
  return {
    status: sale.status || 'cancelled', fulfillmentStatus: sale.fulfillment_status || 'cancelled',
    cancelledAt, cancelledBy: sale.cancelled_by_staff_user_id || sale.cancelled_by_device_id || cancellation.actor_name || 'cloud',
    cancelReason: sale.cancel_reason || cancellation.reason || 'cancelacion_cloud', cancellationId,
    cancellationStatus: sale.cancellation_status || cancellation.status || 'completed', reversalStatus: sale.reversal_status || 'applied',
    cashReversalStatus: sale.cash_reversal_status || cancellation.cash_reversal_status || 'not_required',
    inventoryReversalStatus: sale.inventory_reversal_status || cancellation.inventory_reversal_status || 'not_required',
    creditReversalStatus: sale.credit_reversal_status || cancellation.credit_reversal_status || 'not_required',
    cloudSaleId: sale.id || sale.cloud_sale_id || response.sale?.id || null, cloudFolio: sale.cloud_folio || sale.folio || undefined,
    sourceMode: sale.source_mode || 'cloud_committed', effectsStatus: sale.effects_status || undefined,
    cashEffectStatus: sale.cash_effect_status || undefined, inventoryEffectStatus: sale.inventory_effect_status || undefined,
    creditEffectStatus: sale.credit_effect_status || undefined, cancellationIntegrity: response.integrity || undefined,
    syncStatus: 'SYNCED', cloudSalesSyncStatus: 'synced', cloudSalesLastSyncAt: new Date().toISOString(),
    cloudSalesSyncError: null, cloudServerVersion: Number(sale.server_version || response.server_version || 0) || null
  };
};

// Shared normal/recovery cancellation persistence.  The transaction-log key is
// deterministic, so repeating a completed receipt cannot duplicate a reversal.
export const saveCloudSaleCancellationPatch = async ({ localSale = {}, response = {}, patch = {}, actorHandle = null }) => {
  actorHandle?.assertCurrent();
  await ensureOpen();
  actorHandle?.assertCurrent();
  const cloudSale = response.sale || {};
  const localSaleId = localSale.id || cloudSale.local_sale_id || cloudSale.id || localSale.cloudSaleId;
  if (!localSaleId) return { ...localSale, ...patch };
  const now = new Date().toISOString();
  const deterministicLogId = `txn_cloud_sale_cancel_${localSaleId}`;
  let patchedSale = { ...localSale, ...patch };
  await db.transaction('rw', [db.table(STORES.SALES), db.table(STORES.TRANSACTION_LOG)], async (transaction) => {
    bindActorTransaction(transaction, actorHandle);
    const existing = await transaction.table(STORES.SALES).get(localSaleId);
    actorHandle?.assertCurrent();
    if ((cloudSale.local_sale_id && cloudSale.local_sale_id !== localSaleId)
      || (existing?.cloudSaleId && cloudSale.id && existing.cloudSaleId !== cloudSale.id)
      || (existing?.status === 'closed' && existing?.sourceMode !== 'cloud_committed')
      || (existing?.cancellationId && patch.cancellationId && existing.cancellationId !== patch.cancellationId)) {
      throw new Error('CLOUD_CANCELLATION_LOCAL_IDENTITY_CONFLICT');
    }
    if (Number(existing?.cloudServerVersion || 0) > Number(patch.cloudServerVersion || 0)) {
      throw new Error('CLOUD_CANCELLATION_LOCAL_VERSION_NEWER');
    }
    patchedSale = { ...(existing || localSale), ...patch, id: localSaleId, updatedAt: now };
    await transaction.table(STORES.SALES).put(patchedSale);
    actorHandle?.assertCurrent();
    await transaction.table(STORES.TRANSACTION_LOG).put({
      id: deterministicLogId, type: 'CLOUD_SALE_CANCELLED', status: 'COMPLETED',
      timestamp: patch.cancelledAt || now, updatedAt: now, saleId: localSaleId,
      cloudSaleId: cloudSale.id || localSale.cloudSaleId || null,
      cancellationId: patch.cancellationId || response.cancellation?.id || null,
      folio: patchedSale.folio || patchedSale.cloudFolio || cloudSale.cloud_folio || null,
      cashReversalStatus: patch.cashReversalStatus || null,
      inventoryReversalStatus: patch.inventoryReversalStatus || null,
      creditReversalStatus: patch.creditReversalStatus || null,
      integrityStatus: response.integrity?.is_valid === false ? 'ISSUES_FOUND' : 'OK'
    });
    actorHandle?.assertCurrent();
  });
  actorHandle?.assertCurrent();
  return patchedSale;
};

export const applySaleCancellationFinancialProjection = async ({ responsePayload, actorHandle, executionScope = null }) => {
  actorHandle?.assertCurrent?.();
  const response = responsePayload || {};
  const result = await saveCloudSaleCancellationPatch({
    localSale: {}, response, patch: mapCancellationResponseToLocalPatch(response), actorHandle
  });
  actorHandle?.assertCurrent?.();
  if (typeof window !== 'undefined') {
    ['lanzo:sales-sync-updated', 'lanzo:cash-sync-updated', 'lanzo:products-sync-updated', 'lanzo:customer-credit-sync-updated', 'lanzo:reports-sync-updated']
      .forEach((eventName) => eventName === 'lanzo:cash-sync-updated'
        ? publishCancellationCashUpdate(executionScope)
        : window.dispatchEvent(new CustomEvent(eventName)));
  }
  return result;
};

registerFinancialProjectionHandler('sale.cancel', applySaleCancellationFinancialProjection);

registerFinancialProjectionHandler('sale.credit_cancel_refunded', applySaleCancellationFinancialProjection);
registerFinancialProjectionHandler('customer.allocation_refund', ({ responsePayload, actorHandle, executionScope }) => {
  actorHandle?.assertCurrent('refunds');
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('lanzo:sales-sync-updated'));
    window.dispatchEvent(new CustomEvent('lanzo:customer-credit-sync-updated'));
    window.dispatchEvent(new CustomEvent('lanzo:reports-sync-updated'));
    publishCancellationCashUpdate(executionScope);
  }
  return responsePayload.refund;
});
