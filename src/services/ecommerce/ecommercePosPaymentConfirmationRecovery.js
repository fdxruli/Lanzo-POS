import { useActiveOrders } from '../../hooks/pos/useActiveOrders';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import { db, STORES } from '../db/dexie';
import { checkoutIntentsForOrder } from '../financial/checkoutAttemptRecovery';
import { ECOMMERCE_CONVERSION_STATUS } from './ecommercePosCheckoutConversion';
import { updateEcommerceConversionState } from './ecommercePosConversionState';

// Reverses only the payment marker written by this still-owned checkout when
// the canonical checkout proves it stopped at the closed-cash precondition.
// An intent, binding, sale, identity change, or unreadable ledger keeps the
// original attempt protected for FIN01 recovery.
export async function rollbackEcommercePaymentConfirmationBeforeDispatch({
  orderId,
  attemptId,
  checkoutAttemptId,
  expectedConfirmedAt,
  expectedLicenseIdentity
} = {}) {
  const activeState = useActiveOrders.getState();
  const active = activeState.activeOrders.get(orderId);
  if (!active || active.origin !== 'ecommerce'
    || !attemptId || active.ecommerceConversionAttemptId !== attemptId
    || !checkoutAttemptId || active.checkoutAttemptId !== checkoutAttemptId
    || active.ecommerceCanonicalCheckoutAttemptId !== checkoutAttemptId
    || !expectedConfirmedAt || active.ecommercePaymentConfirmedAt !== expectedConfirmedAt
    || active.ecommerceConversionStatus !== ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE
    || active.ecommerceLicenseIdentity !== expectedLicenseIdentity) {
    return { success: false, code: 'ECOMMERCE_PREPAYMENT_IDENTITY_MISMATCH' };
  }

  let handle;
  try {
    handle = actorRuntimeController.capture('pos');
    handle.assertCurrent('pos');
  } catch {
    return { success: false, code: 'ECOMMERCE_PREPAYMENT_ACTOR_UNAVAILABLE' };
  }
  if (active.ecommerceConversionActorIdentity !== handle.actorKey
    || (active.checkoutActorKey && active.checkoutActorKey !== handle.actorKey)
    || (active.checkoutActorGeneration !== undefined && active.checkoutActorGeneration !== handle.generation)
    || (active.checkoutDeviceRef && active.checkoutDeviceRef !== handle.deviceRef)) {
    return { success: false, code: 'ECOMMERCE_PREPAYMENT_ACTOR_CHANGED' };
  }

  const sales = db.table(STORES.SALES);
  const financialIntents = db.table(STORES.FINANCIAL_INTENTS);
  const patch = {
    ecommerceConversionStatus: ECOMMERCE_CONVERSION_STATUS.PAYMENT_PENDING,
    ecommercePaymentConfirmedAt: null,
    ecommerceSaleExecutionMode: null,
    ecommerceConversionRecoveryFromStatus: null,
    ecommerceConversionError: null,
    ecommerceCheckoutGateStatus: 'authorized',
    ecommerceCheckoutGateCode: null,
    ecommerceCheckoutGateMessage: null,
    updatedAt: new Date().toISOString()
  };

  let reverted = false;
  try {
    reverted = await db.transaction('rw', sales, financialIntents, async () => {
      handle.assertCurrent('pos');
      const row = await sales.get(orderId);
      if (!row || row.status !== 'open' || row.isLockedForCheckout !== true
        || row.id !== active.id || row.origin !== 'ecommerce'
        || row.ecommerceOrderId !== active.ecommerceOrderId
        || row.ecommerceLicenseIdentity !== expectedLicenseIdentity
        || row.checkoutAttemptId !== checkoutAttemptId
        || row.ecommerceConversionAttemptId !== attemptId
        || row.ecommerceConversionActorIdentity !== handle.actorKey
        || row.ecommercePaymentConfirmedAt !== expectedConfirmedAt
        || row.ecommerceConversionStatus !== ECOMMERCE_CONVERSION_STATUS.PROCESSING_SALE
        || row.ecommerceRemoteConversionStatus !== 'reserved'
        || row.ecommerceConvertedSaleId
        || row.checkoutFinancialIntentId || row.checkoutFinancialIdempotencyKey
        || row.ecommerceCloudBoundRequestHash
        || row.ecommerceCloudAuthorityGeneration !== active.ecommerceCloudAuthorityGeneration) return false;

      if (active.ecommerceCloudAuthorityGeneration
        && (row.ecommerceCloudAuthorityState !== 'cloud_preparing'
          || row.ecommerceCloudLocalDeviceRef !== handle.deviceRef
          || row.ecommerceCloudTenantOpaqueId !== handle.tenant?.opaqueId
          || row.ecommerceCloudTenantDatabaseName !== handle.tenant?.databaseName)) return false;

      const intents = await checkoutIntentsForOrder(financialIntents, orderId, row, handle);
      if (intents.length > 0) return false;
      handle.assertCurrent('pos');
      if (await sales.update(orderId, patch) !== 1) return false;
      handle.assertCurrent('pos');
      return true;
    });
  } catch {
    return { success: false, code: 'ECOMMERCE_PREPAYMENT_EVIDENCE_UNAVAILABLE' };
  }

  if (!reverted) return { success: false, code: 'ECOMMERCE_PREPAYMENT_EVIDENCE_INCOMPLETE' };
  let updated;
  try {
    handle.assertCurrent('pos');
    updated = updateEcommerceConversionState(orderId, patch.ecommerceConversionStatus, {
      ...patch,
      ecommerceConversionAttemptId: attemptId,
      ecommerceConversionActorIdentity: handle.actorKey
    });
  } catch {
    return { success: false, code: 'ECOMMERCE_PREPAYMENT_ACTOR_CHANGED' };
  }
  return updated
    ? { success: true, reverted: true }
    : { success: false, code: 'ECOMMERCE_PREPAYMENT_LOCAL_STATE_STALE' };
}
